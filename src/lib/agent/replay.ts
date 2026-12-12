/**
 * LLM-free replay of previously recorded automation steps.
 *
 * Since DOM snapshot [ref] numbers change on every load, each recorded Step
 * carries an ElementMeta (data-testid / id / name / role+name / frames).
 * Replay takes fresh snapshots with ElementMeta, resolves targets to live refs,
 * executes them directly via BrowserController, and reports when a step cannot
 * be replayed so the caller can fall back to the LLM.
 */
import { FatalPageError, type BrowserController } from '../browser/actions';
import { dialogs } from '../browser/dialogs';
import type { ElementMeta } from '../browser/injected';
import { isEnterCombo, isSpaceCombo } from '../browser/keys';
import { t } from '../i18n';
import { expandSecretVariants, originMatches, sessionActiveSecrets, type VaultEntry } from '../vault/store';
import type { CaseResult } from './batch';
import { isRiskyLabel } from './risky';
import { siteRefusal, type SitePolicy } from './sites';
import type { Step } from './steps';
import type { SuiteRun } from './suites';
import { loadAll } from '../read/load-all';
import { loadAllArgs } from '../read/limits';

const GENERATED_ID = /^:|^(mui|ember|radix|headlessui|react-select|react-aria|chakra|downshift|ui-id)[-_:]?\d|\d{3,}/i;

function sameFrames(a?: string[], b?: string[]): boolean {
  const al = a?.length ?? 0;
  const bl = b?.length ?? 0;
  if (al !== bl) return false;
  for (let i = 0; i < al; i++) if (a![i] !== b![i]) return false;
  return true;
}

/**
 * Finds the 0-based index in `metas` matching `target` (live ref = index + 1), or -1 if not found.
 * Priority: data-* test ids → stable id/name → exact role+name → unnamed role+tag+inputType → unique tag+name.
 */
export function matchMetaIndex(metas: (ElementMeta | undefined)[], target: ElementMeta): number {
  let inFrame: number[] = [];
  for (let i = 0; i < metas.length; i++) {
    const m = metas[i];
    if (m && sameFrames(m.frames, target.frames)) inFrame.push(i);
  }
  if (!inFrame.length) return -1;

  const requiresHint = target.hintAttr?.startsWith('data-') || (target.hintAttr === 'id' && !GENERATED_ID.test(target.hint ?? ''));
  if (target.hint && (requiresHint || target.hintAttr === 'name')) {
    const m = inFrame.filter(
      (i) =>
        metas[i]!.hintAttr === target.hintAttr &&
        metas[i]!.hint === target.hint &&
        (target.hintAttr !== 'name' || !target.tag || metas[i]!.tag === target.tag),
    );
    if (m.length === 1) return m[0];
    if (!m.length && requiresHint) return -1;
    if (m.length) inFrame = m;
  }

  // 3. Exact role + accessible name (+ inputType when present)
  const targetName = (target.name ?? '').trim();
  if (targetName) {
    const exact = inFrame.filter(
      (i) =>
        metas[i]!.role === target.role &&
        metas[i]!.name.trim() === targetName &&
        (!target.inputType || metas[i]!.inputType === target.inputType),
    );
    if (exact.length) return exact.length === 1 ? exact[0] : -1;
  }

  // 4. Unnamed inputs (e.g. password / search / file input without label)
  if (!targetName) {
    const unnamed = inFrame.filter(
      (i) =>
        metas[i]!.role === target.role &&
        metas[i]!.tag === target.tag &&
        metas[i]!.inputType === target.inputType &&
        !metas[i]!.name.trim(),
    );
    if (unnamed.length === 1) return unnamed[0];
  }

  // 5. Fallback: unique match on tag + name (if role shifted slightly, e.g. link vs button)
  if (targetName) {
    const byName = inFrame.filter((i) => metas[i]!.tag === target.tag && metas[i]!.name.trim() === targetName);
    if (byName.length === 1) return byName[0];
  }

  return -1;
}

/**
 * Collects the most recent passing recorded Step[] per exact case text
 * from live results and suite history (newest first).
 */
export function findSavedScripts(results?: CaseResult[], history?: SuiteRun[]): Map<string, Step[]> {
  const map = new Map<string, Step[]>();
  const scan = (rs?: CaseResult[]) => {
    if (!rs) return;
    for (const r of rs) {
      if (r.status === 'pass' && r.script?.length && !map.has(r.text)) {
        map.set(r.text, r.script);
      }
    }
  };
  scan(results);
  if (history) {
    for (const run of history) scan(run.results);
  }
  return map;
}

function waitMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function describeStep(s: Step): string {
  const name = s.target?.name || s.target?.hint || s.target?.tag || '';
  switch (s.action) {
    case 'goto':
      return `goto ${s.value ?? s.url ?? ''}`;
    case 'back':
      return 'back';
    case 'forward':
      return 'forward';
    case 'reload':
      return s.hard ? 'reload (hard)' : 'reload';
    case 'click':
      return `${s.double ? 'double-click' : 'click'} ${name}`.trim();
    case 'hover':
      return `hover ${name}`.trim();
    case 'type':
      return s.secretKey ? `fill_saved ${s.secretKey} → ${name}`.trim() : `type ${name}`.trim();
    case 'select':
      return `select "${s.label ?? s.value ?? ''}" in ${name}`.trim();
    case 'drag':
      return `drag ${name}`.trim();
    case 'press':
      return `press ${s.value ?? ''}`;
    case 'scroll':
      return `scroll ${s.value ?? 'down'}`;
    case 'load_all':
      return s.value === 'up' ? 'load all (upward)' : s.fromTop ? 'load all (from the top)' : 'load all';
    case 'wait':
      return s.value ? `wait "${s.value}"` : `wait ${s.seconds ?? 1}s`;
    default:
      return s.action;
  }
}

export interface ReplayOutcome {
  ok: boolean;
  aborted?: boolean;
  /** True when a SitePolicy restriction was violated (must NOT fall back to LLM on a forbidden page). */
  siteViolation?: boolean;
  /** True when a click/Enter/submit matched isRiskyLabel during unattended replay (must stop without clicking or falling back). */
  riskyBlocked?: boolean;
  /** Non-empty when replay failed mechanically or was blocked. */
  fallbackReason?: string;
  /** Number of steps that completed before stopping/failing. */
  completedSteps: number;
  tools: string[];
  secrets: Set<string>;
}

/**
 * Replays `steps` directly via `browser` without calling any LLM.
 * Polls briefly (up to `locateTimeoutMs`) for each target element to appear on SPAs.
 */
export async function replaySteps(opts: {
  browser: BrowserController;
  steps: Step[];
  sites?: SitePolicy;
  vault?: VaultEntry[];
  /**
   * The vault as it is when a saved value is filled. A run copies the vault when it starts; reading
   * it again here means a vault locked (or timed out) during the run fills nothing more.
   */
  resolveVault?: () => Promise<VaultEntry[] | null>;
  signal: AbortSignal;
  locateTimeoutMs?: number;
  pollIntervalMs?: number;
  onStep?: (label: string, index: number) => void;
}): Promise<ReplayOutcome> {
  const { browser, steps, sites, vault, signal } = opts;
  const locateTimeoutMs = opts.locateTimeoutMs ?? 2500;
  const pollIntervalMs = opts.pollIntervalMs ?? 250;
  const tools: string[] = [];
  const secrets = new Set<string>();

  if (!steps.length) {
    return { ok: false, fallbackReason: t('저장된 실행 단계가 없습니다.', 'No recorded steps available.'), completedSteps: 0, tools, secrets };
  }

  /** Resolves one or more targets from a single snapshot so window.__bp.refs stays consistent for multi-ref actions like drag. */
  const resolveTargets = async (targets: ElementMeta[]): Promise<{ refs: number[]; metas: (ElementMeta | undefined)[] } | null> => {
    const deadline = Date.now() + locateTimeoutMs;
    while (!signal.aborted) {
      const snap = await browser.snapshot({ maxElements: 300, maxOffscreen: 120, maxText: 0, includeMeta: true });
      if (signal.aborted) return null;
      if (snap.meta) {
        const indices = targets.map((tgt) => matchMetaIndex(snap.meta!, tgt));
        if (indices.every((idx) => idx >= 0)) {
          return { refs: indices.map((idx) => idx + 1), metas: indices.map((idx) => snap.meta![idx]) };
        }
      }
      if (Date.now() >= deadline) return null;
      await waitMs(Math.min(pollIntervalMs, Math.max(20, deadline - Date.now())), signal);
    }
    return null;
  };

  const resolveRefWithMeta = async (target: ElementMeta | undefined): Promise<{ ref: number; meta?: ElementMeta } | null> => {
    if (!target) return null;
    const r = await resolveTargets([target]);
    return r ? { ref: r.refs[0], meta: r.metas[0] } : null;
  };

  const resolveRef = async (target: ElementMeta | undefined): Promise<number | null> => {
    const r = await resolveRefWithMeta(target);
    return r ? r.ref : null;
  };

  /** What to name a pay/buy/delete/send control in the "skipped" note, judged by its live and its recorded label; undefined when not risky. */
  const riskyName = (live: ElementMeta | undefined, recorded: ElementMeta | undefined): string | undefined =>
    isRiskyLabel(live?.name ?? '', live?.hint) || isRiskyLabel(recorded?.name ?? '', recorded?.hint)
      ? live?.name || recorded?.name || live?.hint || recorded?.hint || 'target'
      : undefined;

  const riskyResult = (what: string, completedSteps: number): ReplayOutcome => ({
    ok: false,
    riskyBlocked: true,
    fallbackReason: t(`무인 재생 중 위험 동작을 건너뛰었습니다: ${what}`, `Skipped risky action during unattended replay: ${what}`),
    completedSteps,
    tools,
    secrets,
  });

  for (let i = 0; i < steps.length; i++) {
    if (signal.aborted) return { ok: false, aborted: true, completedSteps: i, tools, secrets };
    const s = steps[i];
    const label = describeStep(s);
    tools.push(label);
    opts.onStep?.(label, i);

    const dialogAccepted = !!s.dialog;
    if (dialogAccepted) dialogs.setAccept(browser.tabId, true);
    try {
      switch (s.action) {
        case 'goto': {
          const targetUrl = s.value ?? s.url;
          if (!targetUrl) return { ok: false, fallbackReason: 'Missing URL in goto step', completedSteps: i, tools, secrets };
          const why = sites && siteRefusal(targetUrl, sites);
          if (why) return { ok: false, siteViolation: true, fallbackReason: `Site limit refused ${targetUrl}: ${why}`, completedSteps: i, tools, secrets };
          await browser.navigate(targetUrl);
          await browser.settle();
          break;
        }
        case 'back':
          await browser.back();
          await browser.settle();
          break;
        case 'forward':
          await browser.forward();
          await browser.settle();
          break;
        case 'reload':
          await browser.reload(!!s.hard);
          await browser.settle();
          break;
        case 'wait': {
          const secs = Math.min(30, Math.max(0.1, s.seconds ?? (s.value ? 10 : 1)));
          if (s.value) {
            const waited = await browser.waitForText(s.value, secs * 1000);
            if (signal.aborted) return { ok: false, aborted: true, completedSteps: i, tools, secrets };
            if (waited == null) {
              return { ok: false, fallbackReason: t(`"${s.value}" 텍스트가 ${secs}초 안에 나타나지 않았습니다.`, `Text "${s.value}" did not appear within ${secs}s.`), completedSteps: i, tools, secrets };
            }
          } else {
            await waitMs(secs * 1000, signal);
          }
          break;
        }
        case 'scroll': {
          const dir = (s.value === 'up' || s.value === 'down' || s.value === 'left' || s.value === 'right' ? s.value : 'down') as 'up' | 'down' | 'left' | 'right';
          let ref: number | undefined;
          if (s.target) {
            const resolved = await resolveRef(s.target);
            if (signal.aborted) return { ok: false, aborted: true, completedSteps: i, tools, secrets };
            if (resolved == null) {
              return { ok: false, fallbackReason: `Scroll target not found: ${s.target.name || s.target.hint || ''}`, completedSteps: i, tools, secrets };
            }
            ref = resolved;
          }
          await browser.scroll(dir, s.amount, ref);
          await browser.settle();
          break;
        }
        case 'load_all': {
          // Saved or imported steps are clamped like a model's arguments.
          const run = await loadAll(browser, loadAllArgs({ max_rounds: s.amount, max_seconds: s.seconds, direction: s.value, from_top: s.fromTop }), signal);
          if (signal.aborted) return { ok: false, aborted: true, completedSteps: i, tools, secrets };
          if (run.reason === 'page navigated') return { ok: false, fallbackReason: 'The page navigated away while loading it to its end.', completedSteps: i, tools, secrets };
          break;
        }
        case 'press': {
          if (!s.value) return { ok: false, fallbackReason: 'Missing key in press step', completedSteps: i, tools, secrets };
          const enter = isEnterCombo(s.value);
          if ((enter || isSpaceCombo(s.value)) && typeof browser.submitLabel === 'function') {
            // Space presses only the focused button itself; Enter may also submit its form.
            const submitLbl = await browser.submitLabel(0, !enter).catch(() => '');
            if (submitLbl && isRiskyLabel(submitLbl)) {
              return riskyResult(`${submitLbl.split(' · ')[0]} (${enter ? 'Enter' : 'Space'})`, i);
            }
          }
          await browser.pressKey(s.value);
          await browser.settle();
          break;
        }
        case 'click': {
          const resolved = await resolveRefWithMeta(s.target);
          if (signal.aborted) return { ok: false, aborted: true, completedSteps: i, tools, secrets };
          if (!resolved) {
            return {
              ok: false,
              fallbackReason: t(`요소를 찾지 못했습니다: ${s.target?.name || s.target?.hint || s.target?.role || 'target'}`, `Element not found: ${s.target?.name || s.target?.hint || s.target?.role || 'target'}`),
              completedSteps: i,
              tools,
              secrets,
            };
          }
          const { ref, meta: liveMeta } = resolved;
          if (isRiskyLabel(liveMeta?.name ?? '', liveMeta?.hint) || isRiskyLabel(s.target?.name ?? '', s.target?.hint)) {
            const what = liveMeta?.name || s.target?.name || liveMeta?.hint || s.target?.hint || `[${ref}]`;
            return riskyResult(what, i);
          }
          if (sites) {
            const nav = await browser.navTarget(ref);
            if (nav && /^https?:/i.test(nav)) {
              const why = siteRefusal(nav, sites);
              if (why) return { ok: false, siteViolation: true, fallbackReason: `Site limit refused click target: ${why}`, completedSteps: i, tools, secrets };
            }
          }
          await browser.click(ref, !!s.double);
          await browser.settle();
          break;
        }
        case 'hover': {
          const ref = await resolveRef(s.target);
          if (signal.aborted) return { ok: false, aborted: true, completedSteps: i, tools, secrets };
          if (ref == null) {
            return { ok: false, fallbackReason: `Element not found for hover: ${s.target?.name || s.target?.hint || ''}`, completedSteps: i, tools, secrets };
          }
          await browser.hover(ref);
          await browser.settle();
          break;
        }
        case 'type': {
          const ref = await resolveRef(s.target);
          if (signal.aborted) return { ok: false, aborted: true, completedSteps: i, tools, secrets };
          if (ref == null) {
            return { ok: false, fallbackReason: `Element not found for type: ${s.target?.name || s.target?.hint || ''}`, completedSteps: i, tools, secrets };
          }
          if (s.submit && typeof browser.submitLabel === 'function') {
            const submitLbl = await browser.submitLabel(ref).catch(() => '');
            if (submitLbl && isRiskyLabel(submitLbl)) {
              return riskyResult(`${submitLbl.split(' · ')[0]} (Enter)`, i);
            }
          }
          if (s.secretKey) {
            const info = await browser.refOriginInfo(ref);
            if (!info?.ok || !info.origin) {
              return { ok: false, fallbackReason: `Could not verify target frame origin for ${s.secretKey}`, completedSteps: i, tools, secrets };
            }
            const liveVault = opts.resolveVault ? await opts.resolveVault() : vault;
            const entry = liveVault?.find((e) => e.key === s.secretKey && originMatches(info.origin!, e.origins));
            if (!entry) {
              return {
                ok: false,
                fallbackReason: t(`보관함이 잠겨 있거나 이 출처에 허용된 항목(${s.secretKey})이 없습니다.`, `Secret vault is locked or has no entry "${s.secretKey}" allowed on this origin.`),
                completedSteps: i,
                tools,
                secrets,
              };
            }
            if (entry.kind === 'secret' && entry.value) {
              for (const v of expandSecretVariants([entry.value])) {
                secrets.add(v);
                sessionActiveSecrets.add(v);
              }
            }
            await browser.fillSaved(ref, entry.value, {
              requirePassword: entry.kind === 'secret',
              allowedOrigins: entry.origins,
              submit: !!s.submit,
            });
            if (s.submit) await browser.settle();
          } else if (s.secret) {
            return {
              ok: false,
              fallbackReason: t('비밀번호가 저장되지 않은 단계입니다 (보관함 fill_saved를 사용하면 재실행 가능).', 'Masked password step cannot be replayed without vault fill_saved.'),
              completedSteps: i,
              tools,
              secrets,
            };
          } else {
            await browser.type(ref, s.value ?? '', { clear: !s.append, submit: !!s.submit });
            if (s.submit) await browser.settle();
          }
          break;
        }
        case 'select': {
          const ref = await resolveRef(s.target);
          if (signal.aborted) return { ok: false, aborted: true, completedSteps: i, tools, secrets };
          if (ref == null) {
            return { ok: false, fallbackReason: `Element not found for select: ${s.target?.name || s.target?.hint || ''}`, completedSteps: i, tools, secrets };
          }
          await browser.select(ref, s.value || s.label || '');
          await browser.settle();
          break;
        }
        case 'drag': {
          if (!s.target) return { ok: false, fallbackReason: 'Missing drag source target', completedSteps: i, tools, secrets };
          const ends = s.toTarget ? [s.target, s.toTarget] : [s.target];
          const found = await resolveTargets(ends);
          if (signal.aborted) return { ok: false, aborted: true, completedSteps: i, tools, secrets };
          if (!found) {
            return { ok: false, fallbackReason: `${s.toTarget ? 'Drag source or destination' : 'Drag source'} not found: ${s.target.name || s.target.hint || ''}`, completedSteps: i, tools, secrets };
          }
          // Pressing on a risky control and letting go elsewhere can still trigger it: both ends count.
          const risky = ends.map((recorded, k) => riskyName(found.metas[k], recorded)).find(Boolean);
          if (risky) return riskyResult(risky, i);
          if (s.toTarget) await browser.drag(found.refs[0], { toRef: found.refs[1] });
          else await browser.drag(found.refs[0], { dx: s.dx ?? 0, dy: s.dy ?? 0 });
          await browser.settle();
          break;
        }
        default:
          // upload / tab / close_tab: let LLM handle safely (e.g. file upload confirmation & tab scoping)
          return {
            ok: false,
            fallbackReason: t(`재실행이 지원되지 않는 단계(${s.action})입니다.`, `Step "${s.action}" requires LLM fallback.`),
            completedSteps: i,
            tools,
            secrets,
          };
      }
      if (signal.aborted) return { ok: false, aborted: true, completedSteps: i + 1, tools, secrets };
      if (sites) {
        const tabInfo = await browser.tab().catch(() => null);
        const landed = tabInfo?.pendingUrl || tabInfo?.url || '';
        const why = landed ? siteRefusal(landed, sites) : undefined;
        if (why) {
          await (s.action === 'back' ? browser.forward() : browser.back()).catch(() => {});
          return { ok: false, siteViolation: true, fallbackReason: `Navigation left site limit: ${why}`, completedSteps: i + 1, tools, secrets };
        }
      }
    } catch (e) {
      if (e instanceof FatalPageError) throw e;
      if (signal.aborted) return { ok: false, aborted: true, completedSteps: i, tools, secrets };
      return { ok: false, fallbackReason: (e as Error).message, completedSteps: i, tools, secrets };
    } finally {
      if (dialogAccepted) dialogs.setAccept(browser.tabId, false);
    }
  }

  if (signal.aborted) return { ok: false, aborted: true, completedSteps: steps.length, tools, secrets };
  return { ok: true, completedSteps: steps.length, tools, secrets };
}
