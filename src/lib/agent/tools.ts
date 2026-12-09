import { formatConsole } from '../browser/net-copy';
import { listSavedRequests, loadSavedRequests } from '../netruns/store';
import { isRawSite, listRequestsText, requestDetailText, savedRunsText } from './request-tools';
import { FatalPageError, isControllableUrl, type BrowserController } from '../browser/actions';
import { formatSnapshot } from '../browser/format';
import { TabScope } from '../browser/tabscope';
import { t } from '../i18n';
import { debuggerManager } from '../browser/debugger';
import { diffSnapshot, type SnapshotMemo } from '../browser/delta';
import { consoleLog } from '../browser/console';
import { isEnterCombo, isSpaceCombo } from '../browser/keys';
import { dialogs } from '../browser/dialogs';
import { networkLog, type NetEntry } from '../browser/network';
import { sleep } from '../timers';
import { formatSize, getFile, isImageFile, isProbablyText, listFiles, readTextFile, fileToDataUrl, type FolderSource } from '../files/store';
import { parseBool, parseRef } from './history';
import { normalizeTable, type TableData } from './table';
import { isSecretField, MASK, maskSecrets, type Step } from './steps';
import { identityHintForUrl, isIdentitySubmit } from '../identity/hints';
import { defaultIdentityDeps, runIdentityFill, type IdentityConfirm } from '../identity/fill';
import type { IdentityHint } from '../identity/profile';
import { collectMaskSecrets, isAllowedSecretOrigin, loadVaultEntries, originMatches, sessionActiveSecrets, touchVaultActivity, vaultHintsForUrl, type VaultEntry } from '../vault/store';
import { originOfUrl } from './allow';
import { isRiskyLabel, isRiskyUrl, uploadWhat } from './risky';
import type { WebOptions } from '../web/search';
import { runWebTool } from '../web/tool';
import { siteRefusal, type SitePolicy } from './sites';
import { devToolsEnabled, qaToolsEnabled, READ_ONLY, type ToolGroupFlags } from './tool-defs';
import { describeCall } from './tool-labels';
import { checkLinks } from './link-check';
import { readFinishArgs, type FinishCall } from '../autopilot/judge';
import type { ResultColumn } from '../autopilot/types';

export { getToolDefs } from './tool-defs';
export { describeCall } from './tool-labels';

/** What a confirmation asks about: a risky click (or Enter), a local file going to a page, or JS evaluation. */
export type ConfirmKind = 'click' | 'upload' | 'eval';
export type UserActionReason = 'login' | 'captcha' | '2fa' | 'confirm' | 'other';
export interface UserActionResult {
  resumed: boolean;
  note?: string;
}

/** What a confirmer may want to know about the press beyond the button's name (auto-allow judges by it and records it). */
export interface ConfirmDetail {
  /** The page the control is on. */
  url?: string;
  tabId?: number;
  tabTitle?: string;
  /** Whatever else marked the press as risky besides the name shown: the control's test id, or its form's id and address. */
  context?: string;
  /** The press must be asked about whatever rule is on: a password or payment field is involved, or it is not a press of a named button. */
  sensitive?: boolean;
}

/** Yes or no; or yes or no with a line for the tool result saying how the answer came about (auto-allowed, waited for the user). */
export type ConfirmAnswer = boolean | { ok: boolean; note?: string };

function answerOf(answer: ConfirmAnswer): { ok: boolean; note: string } {
  return typeof answer === 'boolean' ? { ok: answer, note: '' } : { ok: answer.ok === true, note: answer.note ?? '' };
}

export interface ToolContext {
  /** The tab actions apply to; with `tabs`, the scope's current tab (switch_tab and open_tab change it). */
  browser: BrowserController;
  /** The tabs a chat may use; absent = only `browser`'s tab (automation runs). */
  tabs?: TabScope;
  folders: FolderSource[];
  vision: boolean;
  signal?: AbortSignal;
  /** Last full snapshot of this conversation; lets action results send only what changed. */
  memo?: SnapshotMemo;
  /**
   * Asks the user before a click on a pay/buy/delete/send control, and before any file upload
   * (kind 'upload'); absent in unattended runs. `host` is the current page's host, so a click can be allowed per site.
   */
  confirm?: (what: string, kind: ConfirmKind, host?: string, detail?: ConfirmDetail) => Promise<ConfirmAnswer>;
  /** Autopilot runs: the result columns of the item in hand and where finish_item hands its result. */
  finishItem?: { columns: readonly ResultColumn[]; submit: (finish: FinishCall) => void };
  /** Always asks before evaluate_js runs, showing the expression (even when confirmRisky is off). */
  confirmEval?: (expression: string) => Promise<boolean>;
  /**
   * Always asks before upload_file sends a local file to a page (even when confirmRisky is off);
   * wins over `confirm` for uploads. Absent with `confirm` in unattended runs, which upload unasked.
   */
  confirmUpload?: (what: string, host?: string, detail?: ConfirmDetail) => Promise<ConfirmAnswer>;
  /**
   * Interactive chat only: pauses the run so the user can log in, solve a CAPTCHA, complete 2FA, etc.
   * Absent in automation and MCP bridge runs, so request_user_action is not offered there.
   */
  requestUserAction?: (reason: UserActionReason, message: string) => Promise<UserActionResult>;
  /** Settings for the web_search tool; absent = no web search (turned off, or an automation run). */
  web?: WebOptions;
  /** Look only: no clicking, typing or other changes to the page, and navigation stays on the site (AI test suggestions). */
  readOnly?: boolean;
  /** Site limit: pages outside it cannot be opened or acted on, and a run whose page leaves it stops. */
  sites?: SitePolicy;
  /** Optional tool groups: qa (check_links, check_accessibility, get_console, list_requests, get_request) and dev (evaluate_js). */
  toolGroups?: ToolGroupFlags;
  /** Sites whose requests get_request and list_requests show unmasked (the user's choice in Settings). */
  rawRequestSites?: string[];
  /** Legacy flag migrated to toolGroups.qa; kept for backwards compatibility with older callers/tests. */
  linkCheck?: boolean;
  /** Unlocked vault entries available to fill_saved (metadata exposed per origin; values stay hidden). */
  vault?: VaultEntry[];
  /** Explicit override for whether fill_saved is listed in tool definitions (e.g. MCP schema snapshot). */
  hasVault?: boolean;
  /** Labels and sites of the stored identity profiles (never their values); present = fill_identity is offered. */
  identity?: IdentityHint[];
  /** Asks the user before fill_identity writes a profile into a form; absent in unattended runs, which fill only pre-approved sites. */
  confirmIdentity?: IdentityConfirm;
  /** Secret values injected in this session; masked out of all subsequent tool outputs and screenshots. */
  activeSecrets?: Set<string>;
  /**
   * Nobody is watching this run (autopilot): an address that reads like pay/delete/send is asked
   * about like such a button, and saved logins and identity profiles are not used.
   */
  unattended?: boolean;
}

export interface ToolOutput {
  text: string;
  images?: string[];
  error?: boolean;
  /** The run cannot continue (tab closed, page can never be controlled). */
  fatal?: boolean;
  /** Wall time of the tool call. */
  ms?: number;
  /** Data the model presented with present_table, rendered in the UI. */
  table?: TableData;
  /** The browser action that was performed, recorded for replay (Playwright export). */
  step?: Step;
  /** Web pages a web_search call found or read, shown to the user as links. */
  sources?: { title: string; url: string; date?: string }[];
  /** The user said no to this action: the run ends here, whatever the model would do next. */
  declined?: boolean;
  /** The task reported its result (finish_item): the run ends here as finished. */
  final?: boolean;
  /** The user pressed Stop while a tool was waiting for them (e.g. request_user_action). */
  aborted?: boolean;
  /** Replaces describeCall's label once the action ran (a typed secret is masked). */
  label?: string;
  /** The value typed into a password-like field: kept in memory only, to mask it in what is exported. */
  secretValue?: string;
}

const ACTIONS = new Set(['click', 'type', 'fill_saved', 'fill_identity', 'select_option', 'hover', 'drag', 'press_key', 'scroll', 'navigate', 'go_back', 'go_forward', 'reload', 'wait', 'upload_file']);
const QA_TOOL_NAMES = new Set(['check_links', 'check_accessibility', 'get_console', 'list_requests', 'get_request']);

function makeMaskFn(ctx: Pick<ToolContext, 'activeSecrets' | 'vault'>): ((s: string) => string) | undefined {
  const variants = collectMaskSecrets(ctx);
  return variants.length ? (s: string) => maskSecrets(s, variants) : undefined;
}

function applyActiveSecretMask(out: ToolOutput, ctx: Pick<ToolContext, 'activeSecrets' | 'vault'>): ToolOutput {
  const variants = collectMaskSecrets(ctx);
  if (!variants.length) return out;
  const maskedText = maskSecrets(out.text, variants);
  const maskedTable = out.table
    ? {
        ...out.table,
        title: out.table.title ? maskSecrets(out.table.title, variants) : undefined,
        columns: out.table.columns.map((c) => maskSecrets(c, variants)),
        rows: out.table.rows.map((r) => r.map((cell) => maskSecrets(cell, variants))),
      }
    : undefined;
  return { ...out, text: maskedText, ...(maskedTable ? { table: maskedTable } : {}) };
}

const NO_SAVED_RUN = 'No saved run with that id. Call list_requests with run="list" to see the saved runs.';

/** The requests to look in: a saved run's, or what was recorded for the tab. */
async function requestSource(run: unknown, tabId: number): Promise<NetEntry[] | null> {
  if (!run) return networkLog.entries.filter((e) => e.tabId === tabId);
  const set = await loadSavedRequests(String(run));
  return set ? set.entries : null;
}

async function listRequests(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  if (args.run === 'list') return { text: savedRunsText(await listSavedRequests()) };
  const entries = await requestSource(args.run, ctx.browser.tabId);
  if (!entries) return { text: NO_SAVED_RUN, error: true };
  const text = listRequestsText(
    entries,
    { query: optionalText(args.query), method: optionalText(args.method), status: optionalText(args.status), type: optionalText(args.type), offset: Number(args.offset) || 0, limit: Number(args.limit) || undefined },
    ctx.rawRequestSites ?? [],
  );
  return { text };
}

async function getRequest(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  const entries = await requestSource(args.run, ctx.browser.tabId);
  if (!entries) return { text: NO_SAVED_RUN, error: true };
  const id = String(args.id ?? '').replace(/^\[|\]$/g, '');
  const entry = entries.find((e) => e.key === id);
  if (!entry) return { text: `No request with the id "${id}". Use an id in brackets from list_requests.`, error: true };
  return { text: requestDetailText(entry, { raw: isRawSite(entry.url, ctx.rawRequestSites ?? []), mask: makeMaskFn(ctx), maxBody: Number(args.max_body) || undefined }) };
}

async function savedConsole(run: string, level: 'all' | 'error' | 'warning', query: string, limit: number, ctx: ToolContext): Promise<ToolOutput> {
  const set = await loadSavedRequests(run);
  if (!set) return { text: NO_SAVED_RUN, error: true };
  const q = query.trim().toLowerCase();
  const rows = set.console.filter((e) => (level === 'all' || e.level === level) && (!q || e.text.toLowerCase().includes(q) || (e.url ?? '').toLowerCase().includes(q)));
  if (!rows.length) return { text: 'No matching console entries in that saved run.' };
  const shown = rows.slice(-Math.min(100, Math.max(1, limit)));
  const mask = makeMaskFn(ctx);
  const text = `Console entries (${shown.length} of ${rows.length}):\n${formatConsole(shown, { mask: true })}`;
  return { text: mask ? mask(text) : text };
}

const optionalText = (v: unknown): string | undefined => (v == null ? undefined : String(v));

export async function executeTool(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  const t0 = Date.now();
  const out = applyActiveSecretMask(await executeToolInner(name, args, ctx), ctx);
  out.ms = Date.now() - t0;
  return out;
}

/** finish_item: hands the item's result to the autopilot runner, which judges it and writes the ledger. */
function finishItem(args: Record<string, unknown>, ctx: ToolContext): ToolOutput {
  if (!ctx.finishItem) return { text: 'finish_item is only available in autopilot runs.', error: true };
  const read = readFinishArgs(args, ctx.finishItem.columns);
  if (!read.ok) return { text: `Not recorded: ${read.error} Call finish_item again.`, error: true };
  ctx.finishItem.submit(read.finish);
  return { text: 'Recorded. This item is closed.', final: true };
}

async function executeToolInner(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  // Enforced here, not only by leaving the tools out: a model may call a tool it was not given.
  if (ctx.readOnly && !READ_ONLY.has(name)) return { text: `"${name}" is not available here: this run may only look at the page, not change it.`, error: true };
  if (QA_TOOL_NAMES.has(name) && !qaToolsEnabled(ctx)) return { text: `${name} is turned off (Settings → Tool groups → QA).`, error: true };
  if (name === 'evaluate_js' && !devToolsEnabled(ctx)) return { text: 'evaluate_js is turned off (Settings → Tool groups → Dev).', error: true };
  if (name === 'web_search' && ctx.sites) return { text: 'Web search is off while the site limit is on: it would read pages of other sites.', error: true };
  if (name === 'finish_item') return finishItem(args, ctx);
  if (name === 'list_tabs' || name === 'switch_tab' || name === 'open_tab' || name === 'close_tab') return tabTool(name, args, ctx);
  const b = ctx.browser;
  try {
    if (name === 'get_page') return withPage(ctx, '', false);
    if (name === 'get_page_text') {
      const offset = Number(args.offset) || 0;
      const r = await b.fullText(offset, 12000, makeMaskFn(ctx));
      const end = offset + r.text.length;
      return { text: `Page text (${offset}-${end} of ${r.total} chars${end < r.total ? `; call again with offset=${end} for more` : ''}):\n${r.text}` };
    }
    if (name === 'find') {
      const query = String(args.query ?? '').trim();
      if (!query) return { text: 'find needs a non-empty query.', error: true };
      const max = Math.min(50, Math.max(1, Number(args.max) || 20));
      const found = await b.find(query, max);
      if (!found.length) return { text: `No visible elements matched "${query}".` };
      const lines = found.map((e) => `[${e.ref}] ${e.role}${e.name ? ` "${e.name}"` : ''}${e.hint ? ` {${e.hint}}` : ''}${e.inView ? '' : ' (off-screen)'}`);
      return { text: `Found ${found.length} element${found.length === 1 ? '' : 's'} matching "${query}":\n${lines.join('\n')}` };
    }
    if (name === 'get_console') {
      const rawLevel = String(args.level ?? 'all').toLowerCase();
      const level = rawLevel === 'error' || rawLevel === 'warning' ? rawLevel : 'all';
      const query = String(args.query ?? '');
      const limit = Number(args.limit) || 30;
      if (args.run) return savedConsole(String(args.run), level, query, limit, ctx);
      return { text: consoleLog.formatQuery(b.tabId, { level, query, limit }) };
    }
    if (name === 'list_requests') return await listRequests(args, ctx);
    if (name === 'get_request') return await getRequest(args, ctx);
    if (name === 'evaluate_js') return await evaluateJs(args, ctx);
    if (name === 'screenshot') return { text: 'Screenshot attached.', images: [await b.screenshot(collectMaskSecrets(ctx))] };
    if (name === 'present_table') {
      const table = normalizeTable(args);
      if (!table.rows.length) return { text: 'present_table needs at least one row (rows: array of arrays of cell texts, columns: array of headers).', error: true };
      return {
        text: `A table "${table.title ?? ''}" with ${table.rows.length} rows and the columns [${table.columns.join(', ')}] is now shown to the user. Do not repeat the rows; add at most a one-sentence summary.`,
        table,
      };
    }
    if (name === 'check_links') return checkLinks(ctx, parseBool(args.same_origin, true), Math.min(300, Math.max(1, Number(args.max) || 100)));
    if (name === 'check_accessibility') {
      const r = await b.accessibilityAudit();
      const total = Object.values(r.counts).reduce((a, n) => a + n, 0);
      const lines = [
        `Accessibility audit: ${total} issue${total === 1 ? '' : 's'} (${Object.entries(r.counts)
          .map(([k, n]) => `${k}: ${n}`)
          .join(', ') || 'none'}). lang="${r.lang || '(missing)'}", ${r.checkedText} text elements checked for contrast.`,
        `Headings: ${r.headings.join(' | ') || '(none)'}`,
        ...r.issues.slice(0, 25).map((i) => `- [${i.type}] ${i.element} — ${i.detail}`),
      ];
      if (r.issues.length > 25) lines.push(`(+${r.issues.length - 25} more in the table)`);
      lines.push('The contrast check is an approximation (nearest solid background); treat it as "possible".');
      return {
        text: lines.join('\n'),
        table: r.issues.length ? { title: t('접근성 점검', 'Accessibility check'), columns: ['type', 'element', 'detail'], rows: r.issues.map((i) => [i.type, i.element, i.detail]) } : undefined,
      };
    }
    if (name === 'inspect_request') {
      const found = networkLog.find(b.tabId, String(args.query ?? ''));
      if (!found.length) return { text: 'No matching requests recorded for this tab (the network log only covers actions made while this panel was open).' };
      const maskFn = makeMaskFn(ctx);
      return { text: found.map((e) => networkLog.describe(e, 1500, maskFn)).join('\n\n---\n\n') };
    }
    if (name === 'list_files') {
      const entries = await listFiles(ctx.folders, String(args.path ?? ''));
      if (!entries.length) return { text: 'No files.' };
      return { text: entries.map((e) => (e.kind === 'dir' ? `${e.path}/` : `${e.path} (${formatSize(e.size)})`)).join('\n') };
    }
    if (name === 'read_file') {
      const path = String(args.path ?? '');
      const file = await getFile(ctx.folders, path);
      if (isImageFile(file.name)) {
        if (!ctx.vision) return { text: `${path} is an image; this model has no vision enabled.`, error: true };
        return { text: `Image ${path} attached.`, images: [await fileToDataUrl(file)] };
      }
      if (!(await isProbablyText(file))) return { text: `${path} is a binary file (${formatSize(file.size)}); cannot read it as text.`, error: true };
      const r = await readTextFile(file, Number(args.offset) || 0);
      return {
        text: `File ${path} (${r.total != null ? `${r.total} chars` : formatSize(file.size)}${r.more ? `, showing from ${Number(args.offset) || 0}; call again with offset=${r.nextOffset} for more` : ''}):\n${r.text}`,
      };
    }
    if (name === 'web_search') {
      if (!ctx.web) return { text: 'Web search is turned off (Settings → Web search). Answer from the page, or use navigate to open a search site.', error: true };
      return await runWebTool(args, { ...ctx.web, signal: ctx.signal });
    }
    if (name === 'request_user_action') {
      if (!ctx.requestUserAction) return { text: 'request_user_action is not available in this run.', error: true };
      const rawReason = String(args.reason ?? 'other');
      const reason: UserActionReason = (['login', 'captcha', '2fa', 'confirm', 'other'] as const).includes(rawReason as UserActionReason)
        ? (rawReason as UserActionReason)
        : 'other';
      const message = String(args.message ?? '').trim() || 'Please complete this step and press Continue.';
      const res = await ctx.requestUserAction(reason, message);
      if (!res.resumed || ctx.signal?.aborted) {
        return { text: 'Stopped by user while waiting for manual action.', aborted: true };
      }
      if (ctx.memo) {
        ctx.memo.tabId = undefined;
        ctx.memo.text = undefined;
      }
      const note = res.note?.trim();
      const prefix = `User resumed after manual action (${reason}).${note ? `\nUser note: ${note}` : ''}`;
      try {
        return await withPage(ctx, prefix, false);
      } catch (e) {
        return { text: `${prefix}\n\n(Could not read page snapshot: ${(e as Error).message})` };
      }
    }
    if (!ACTIONS.has(name)) return { text: `Unknown tool "${name}".`, error: true };
    if (ctx.unattended && (name === 'fill_saved' || name === 'fill_identity')) return { text: 'Saved logins and identity profiles are not used in an unattended run.', error: true };

    // Dialogs and the network log need the debugger from the first action on, not
    // only once a click or keystroke happens to attach it. Best effort: navigate
    // must still work from a page that can't be attached (new tab page).
    await debuggerManager.attach(b.tabId).catch(() => {});
    if (ctx.readOnly && name === 'navigate') {
      const here = safeOrigin((await b.tab()).url);
      if (!here || safeOrigin(String(args.url ?? '')) !== here) return { text: 'This run may only open pages of the current site.', error: true };
    }
    if (ctx.sites) {
      const refused = await siteLimitRefusal(name, args, b, ctx.sites);
      if (refused) return { text: refused, error: true };
    }
    const confirm = confirmerFor(name, ctx);
    let confirmNote = '';
    if (confirm) {
      const risky = await riskyAction(name, args, b, !!ctx.unattended);
      if (risky) {
        const tab = await b.tab().catch(() => undefined);
        const answer = answerOf(await confirm(risky.what, risky.kind, originOfUrl(tab?.url), { url: tab?.url, tabId: b.tabId, tabTitle: tab?.title, sensitive: risky.sensitive, context: risky.context ?? '' }));
        if (!answer.ok) return { text: `The user declined "${risky.what}". The run was stopped; nothing was done.${answer.note ? ` ${answer.note}` : ''}`, error: true, declined: true };
        confirmNote = answer.note;
      }
    }
    const label = describeCall(name, args);
    const actionId = networkLog.beginAction(label, b.tabId);
    const startedAt = Date.now();
    consoleLog.setAction(label);
    const dialog = parseBool(args.accept_dialog, false);
    dialogs.setAccept(b.tabId, dialog);
    let msg: string;
    let step: Step | undefined;
    let secretValue: string | undefined;
    b.lastTarget = undefined;
    try {
      switch (name) {
        case 'click': {
          const double = parseBool(args.double, false);
          const clicked = await b.describe(parseRef(args.ref)).catch(() => undefined);
          if (clicked && isIdentitySubmit((await b.tab().catch(() => undefined))?.url, clicked.name)) {
            throw new Error('This button sends an identity-verification request to the user\'s phone. You cannot press it with click: call fill_identity (it presses it on sites the user pre-approved), or ask the user to press it.');
          }
          msg = await b.click(parseRef(args.ref), double);
          step = { action: 'click', target: b.lastTarget, double, dialog };
          break;
        }
        case 'type': {
          const text = String(args.text ?? '');
          const submit = parseBool(args.submit, false);
          const clear = parseBool(args.clear, true);
          msg = await b.type(parseRef(args.ref), text, { clear, submit });
          // A password, code or card number stays out of the action log, reports and exported scripts.
          if (isSecretField(b.lastTarget) && text) {
            secretValue = text;
            ctx.activeSecrets?.add(text);
            sessionActiveSecrets.add(text);
            msg = msg.replace(JSON.stringify(text.length > 60 ? text.slice(0, 60) + '…' : text), `"${MASK}"`);
            step = { action: 'type', target: b.lastTarget, submit, dialog, secret: true, append: !clear || undefined };
          } else step = { action: 'type', target: b.lastTarget, value: text, submit, dialog, append: !clear || undefined };
          break;
        }
        case 'fill_saved': {
          const key = String(args.key ?? '').trim();
          const ref = parseRef(args.ref);
          const submit = parseBool(args.submit, false);
          // Always resolve from live vault state so locking or idle-expiry stops in-flight fills.
          const liveVault = await loadVaultEntries();
          if (!liveVault) throw new Error('The vault is locked or empty. Ask the user to unlock it in Settings.');
          const info = await b.refOriginInfo(ref);
          if (!info?.ok) throw new Error(info?.error ?? `ref ${ref} not found.`);
          const entry = liveVault.find((e) => e.key === key && originMatches(info.origin, e.origins));
          // Uniform error prevents cross-origin key existence probing.
          if (!entry) throw new Error(`Saved key "${key}" is not available for origin "${info.origin || '(unknown)'}".`);
          if (entry.kind === 'secret' && (!info.origin || !isAllowedSecretOrigin(info.origin))) {
            throw new Error(`Saved secret "${key}" requires HTTPS (http:// is only allowed for localhost, 127.0.0.1, or [::1]); refused on "${info.origin || '(unknown)'}".`);
          }
          if (entry.kind === 'secret' && info.inputType !== 'password') {
            throw new Error(`Saved secret "${key}" can only be filled into a password field (target is <${info.tag ?? 'unknown'}${info.inputType ? ` type="${info.inputType}"` : ''}>).`);
          }
          if (entry.kind === 'secret' && info.formActionError) {
            throw new Error(info.formActionError);
          }
          await touchVaultActivity();
          // Register secret BEFORE injecting so downstream masking still applies even if injection throws.
          if (entry.kind === 'secret') {
            secretValue = entry.value;
            ctx.activeSecrets?.add(entry.value);
            sessionActiveSecrets.add(entry.value);
          }
          if (typeof b.fillSaved === 'function') {
            await b.fillSaved(ref, entry.value, { requirePassword: entry.kind === 'secret', allowedOrigins: entry.origins, submit });
          } else {
            await b.type(ref, entry.value, { clear: true, submit });
          }
          if (entry.kind === 'secret') {
            msg = `Filled saved secret "${entry.key}" into [${ref}] (value hidden)${submit ? ' and pressed Enter' : ''}`;
            step = { action: 'type', target: b.lastTarget, submit, dialog, secret: true, secretKey: entry.key };
          } else {
            msg = `Filled saved snippet "${entry.key}" into [${ref}]${submit ? ' and pressed Enter' : ''}`;
            step = { action: 'type', target: b.lastTarget, value: entry.value, submit, dialog };
          }
          break;
        }
        case 'fill_identity': {
          const filled = await runIdentityFill(
            {
              browser: b,
              mode: 'agent',
              profileLabel: args.profile != null ? String(args.profile) : undefined,
              confirm: ctx.confirmIdentity,
            },
            {
              ...defaultIdentityDeps,
              // Also in the run's own set, which masks its reports and exported scripts.
              registerSecrets: (values) => {
                defaultIdentityDeps.registerSecrets(values);
                for (const v of values) ctx.activeSecrets?.add(v);
              },
            },
          );
          if (filled.declined) return { text: filled.message, error: true, declined: true };
          if (!filled.ok) throw new Error(filled.message);
          msg = filled.message;
          step = { action: 'identity', value: filled.profileLabel };
          break;
        }
        case 'select_option': {
          b.lastSelected = undefined;
          msg = await b.select(parseRef(args.ref), String(args.option ?? ''));
          const chosen = b.lastSelected as { value: string; label: string } | undefined;
          step = { action: 'select', target: b.lastTarget, value: chosen?.value || undefined, label: chosen?.label ?? String(args.option ?? '') };
          break;
        }
        case 'hover':
          msg = await b.hover(parseRef(args.ref));
          step = { action: 'hover', target: b.lastTarget };
          break;
        case 'drag': {
          const fromRef = parseRef(args.from_ref);
          const toRef = args.to_ref != null ? parseRef(args.to_ref) : undefined;
          const dx = args.dx != null ? Number(args.dx) : undefined;
          const dy = args.dy != null ? Number(args.dy) : undefined;
          const hasDelta = (dx !== undefined && Number.isFinite(dx)) || (dy !== undefined && Number.isFinite(dy));
          if (toRef == null && !hasDelta) throw new Error('drag needs either to_ref or numeric dx/dy.');
          msg = await b.drag(fromRef, { toRef, dx: Number.isFinite(dx) ? dx : 0, dy: Number.isFinite(dy) ? dy : 0 });
          step = { action: 'drag', target: b.lastTarget, ...(b.lastDropTarget ? { toTarget: b.lastDropTarget } : { dx: Number.isFinite(dx) ? dx : 0, dy: Number.isFinite(dy) ? dy : 0 }) };
          break;
        }
        case 'upload_file': {
          const file = await getFile(ctx.folders, String(args.path ?? ''));
          if (file.size > 20 * 1024 * 1024) throw new Error(`${file.name} is too large to upload through the extension (${formatSize(file.size)}; limit 20 MB).`);
          msg = await b.setFile(parseRef(args.ref), file);
          step = { action: 'upload', target: b.lastTarget, value: file.name };
          break;
        }
        case 'press_key':
          await b.pressKey(String(args.key ?? 'Enter'));
          msg = `Pressed ${args.key}`;
          step = { action: 'press', value: String(args.key ?? 'Enter'), dialog };
          break;
        case 'scroll': {
          const dir = String(args.direction ?? 'down').toLowerCase() as 'up' | 'down' | 'left' | 'right';
          msg = await b.scroll(dir, args.amount != null ? Number(args.amount) : undefined, args.ref != null ? parseRef(args.ref) : undefined);
          step = { action: 'scroll', value: dir, amount: Number(/(\d+)px/.exec(msg)?.[1]) || undefined };
          break;
        }
        case 'navigate':
          msg = await b.navigate(String(args.url ?? ''));
          step = { action: 'goto', value: msg.replace(/^Navigated to /, '') };
          break;
        case 'go_back':
          msg = await b.back();
          step = { action: 'back' };
          break;
        case 'go_forward':
          msg = await b.forward();
          step = { action: 'forward' };
          break;
        case 'reload': {
          const hard = parseBool(args.hard, false);
          msg = await b.reload(hard);
          step = { action: 'reload', hard: hard || undefined };
          break;
        }
        default: {
          const until = String(args.until_text ?? '').trim();
          const s = Math.min(30, Math.max(0.5, Number(args.seconds) || (until ? 10 : 2)));
          if (until) {
            const took = await b.waitForText(until, s * 1000);
            msg = took != null ? `"${until}" appeared after ${took}s` : `Waited ${s}s but "${until}" did not appear on the page`;
          } else {
            await sleep(s * 1000, ctx.signal);
            msg = `Waited ${s}s`;
          }
          step = { action: 'wait', value: until || undefined, seconds: s };
        }
      }
      await b.settle();
    } finally {
      networkLog.endAction(actionId);
      consoleLog.setAction(undefined);
      dialogs.setAccept(b.tabId, false);
    }
    const stop = await siteLimitStop(b, ctx, name === 'go_back');
    if (stop) return { ...stop, step };
    const notes = dialogs.takeNotes(b.tabId);
    const net = networkLog.summarizeAction(actionId, b.tabId);
    const js = consoleLog.summarize(b.tabId, startedAt);
    const opened = (await ctx.tabs?.takeOpened()) ?? [];
    const tabs = opened.length
      ? `\nThe page opened ${opened.length === 1 ? 'a new tab' : 'new tabs'}, now among your tabs: ${opened.join('; ')}. You are still in ${ctx.tabs!.alias(b.tabId)}; use switch_tab to work in ${opened.length === 1 ? 'it' : 'one'}.`
      : '';
    const out = await withPage(ctx, msg + (confirmNote ? `\n${confirmNote}` : '') + (notes.length ? `\n${notes.join('\n')}` : '') + tabs + (net ? `\n${net}` : '') + (js ? `\n${js}` : ''), true);
    return {
      ...out,
      step,
      ...(secretValue
        ? {
            label: name === 'type' ? describeCall(name, { ...args, text: MASK }) : describeCall(name, args),
            secretValue,
          }
        : {}),
    };
  } catch (e) {
    return { text: `Error: ${(e as Error).message}`, error: true, fatal: e instanceof FatalPageError };
  }
}

/** Who asks the user before this action: an upload has its own question, asked even with risky-click confirmation off. */
function confirmerFor(name: string, ctx: ToolContext): ToolContext['confirm'] {
  const ask = name === 'upload_file' ? ctx.confirmUpload : undefined;
  return ask ? (what, _kind, host, detail) => ask(what, host, detail) : ctx.confirm;
}

/** Why the site limit refuses this action before it runs, or undefined. */
async function siteLimitRefusal(name: string, args: Record<string, unknown>, b: BrowserController, sites: SitePolicy): Promise<string | undefined> {
  if (name === 'navigate') {
    const why = siteRefusal(String(args.url ?? ''), sites);
    return why && `Not opened: ${why} Only the allowed sites can be opened; tell the user if the task needs another one.`;
  }
  // On a page outside the limit (where the chat started, say) the AI may only look, or navigate away.
  const tab = await b.tab();
  const here = tab.url || tab.pendingUrl || '';
  const hereWhy = here ? siteRefusal(here, sites) : undefined;
  if (hereWhy) return `"${name}" is not allowed on this page: ${hereWhy} You can read it, or use navigate to open an allowed site.`;
  if (name === 'click') {
    const to = await b.navTarget(parseRef(args.ref));
    const why = /^https?:/i.test(to) ? siteRefusal(to, sites) : undefined;
    if (why) return `Not clicked: [${args.ref}] leads to ${to}, and ${why} Only the allowed sites can be opened.`;
  }
  return undefined;
}

/** The tab's address and why the site limit refuses it, when it is outside the allowed sites. */
async function offSite(b: BrowserController, sites: SitePolicy): Promise<{ url: string; why: string } | undefined> {
  const tab = await b.tab().catch(() => null);
  const url = tab?.pendingUrl || tab?.url || '';
  const why = url ? siteRefusal(url, sites) : undefined;
  return why ? { url, why: why.replace(/\.$/, '') } : undefined;
}

/**
 * After an action: a redirect, a script or a form can still take the page off the allowed sites.
 * The page is sent back once and the run stops, so the AI does not keep working there.
 */
async function leftSites(b: BrowserController, sites: SitePolicy, wentBack: boolean): Promise<string | undefined> {
  const off = await offSite(b, sites);
  if (!off) return undefined;
  // go_back that left the sites is undone by going forward, anything else by going back.
  const undo = wentBack ? chrome.tabs.goForward(b.tabId).then(() => b.settle()) : b.back();
  const back = await undo.then(
    () => (wentBack ? ' and went forward again' : ' and went back'),
    () => '',
  );
  return `Stopped: the page went to ${off.url}, outside the allowed sites (${off.why})${back}. The run ends here; tell the user what happened.`;
}

/** The result that ends the run when an action (or evaluate_js) took the page off the allowed sites, or undefined. */
async function siteLimitStop(b: BrowserController, ctx: ToolContext, wentBack = false): Promise<ToolOutput | undefined> {
  if (!ctx.sites) return undefined;
  const left = await leftSites(b, ctx.sites, wentBack);
  return left ? { text: left, error: true, fatal: true } : undefined;
}

/**
 * evaluate_js: always asked about first. Afterwards, failed or not, the page is checked against the
 * site limit like after any action: a script can navigate, also when it throws or times out.
 */
async function evaluateJs(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  const b = ctx.browser;
  const expression = String(args.expression ?? '').trim();
  if (!expression) return { text: 'evaluate_js needs a JavaScript expression.', error: true };
  if (ctx.sites) {
    const refused = await siteLimitRefusal('evaluate_js', args, b, ctx.sites);
    if (refused) return { text: refused, error: true };
  }
  const ask = ctx.confirmEval ?? (ctx.confirm ? async (expr: string) => answerOf(await ctx.confirm!(expr, 'eval')).ok : undefined);
  if (!ask) return { text: 'evaluate_js requires interactive user confirmation and cannot run unattended.', error: true };
  if (!(await ask(expression))) {
    return { text: 'The user declined running this JavaScript expression. The run was stopped; nothing was run.', error: true, declined: true };
  }
  let out: ToolOutput;
  try {
    await debuggerManager.attach(b.tabId);
    out = { text: `Result:\n${await b.evaluateJs(expression, 4000, makeMaskFn(ctx))}` };
  } catch (e) {
    out = { text: `Error: ${(e as Error).message}`, error: true, fatal: e instanceof FatalPageError };
  }
  return (await siteLimitStop(b, ctx)) ?? out;
}

function safeOrigin(url?: string) {
  try {
    const u = new URL(url ?? '');
    return /^https?:$/.test(u.protocol) ? u.origin : '';
  } catch {
    return '';
  }
}

interface RiskyAction {
  what: string;
  kind: ConfirmKind;
  sensitive: boolean;
  /** The rest of the text the risk was read from (see ConfirmDetail.context). */
  context?: string;
}

/**
 * The control a pay/buy/delete/send action would trigger, when the user should say yes first:
 * a click on such a button, a drag that starts or ends on one, Space on a focused one, or
 * submitting a form whose button or action is one (Enter, type with submit). Also every upload.
 * `sensitive`: no standing rule may answer for the user (see ConfirmDetail).
 */
async function riskyAction(name: string, args: Record<string, unknown>, b: BrowserController, unattended = false): Promise<RiskyAction | undefined> {
  if (name === 'click') {
    const ref = parseRef(args.ref);
    const el = await b.describe(ref);
    if (el && isRiskyLabel(el.name, el.hint)) return { what: el.name || el.hint || `[${args.ref}]`, kind: 'click', sensitive: await b.secretFieldNear(ref), context: el.hint };
    // A link named "Continue" can still lead to /account/delete.
    const to = unattended ? await b.navTarget(ref) : '';
    return to && isRiskyUrl(to) ? { what: `${el?.name || `[${args.ref}]`} → ${addressLabel(to)}`, kind: 'click', sensitive: true } : undefined;
  }
  if (name === 'navigate') {
    const url = String(args.url ?? '').trim();
    const target = /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`;
    return unattended && isRiskyUrl(target) ? { what: addressLabel(target), kind: 'click', sensitive: true } : undefined;
  }
  if (name === 'drag') {
    // Both ends: pressing on a "Delete" button and letting go elsewhere can still trigger it.
    for (const ref of [args.from_ref, args.to_ref]) {
      if (ref == null) continue;
      const el = await b.describe(parseRef(ref));
      if (el && isRiskyLabel(el.name, el.hint)) return { what: el.name || el.hint || `[${ref}]`, kind: 'click', sensitive: true };
    }
    return undefined;
  }
  // press_key without a key presses Enter (see executeToolInner).
  const key = name === 'press_key' ? String(args.key ?? 'Enter') : '';
  if (key && isSpaceCombo(key)) {
    // Space activates a focused button but only types in a field: it never submits a form.
    const label = await b.submitLabel(0, true);
    return label && isRiskyLabel(label) ? { what: `${label} (Space)`, kind: 'click', sensitive: await b.secretFieldNear(0) } : undefined;
  }
  const enter = !!key && isEnterCombo(key);
  if (enter || ((name === 'type' || name === 'fill_saved') && parseBool(args.submit, false))) {
    const ref = enter ? 0 : parseRef(args.ref);
    const label = await b.submitLabel(ref);
    if (!label || !isRiskyLabel(label)) return undefined;
    // A saved login is a password on its way to the page.
    return { what: `${label.split(' · ')[0]} (Enter)`, kind: 'click', sensitive: name === 'fill_saved' || (await b.secretFieldNear(ref)), context: label };
  }
  // A page's text can talk the model into handing it a local file: every upload is asked about.
  if (name === 'upload_file') return { what: uploadWhat(String(args.path ?? ''), (await b.tab().catch(() => undefined))?.url), kind: 'upload', sensitive: true };
  return undefined;
}

const ADDRESS_LABEL_CHARS = 80;

/** An address as shown in a confirm question: host and path, never the query values. */
function addressLabel(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname}${u.search ? '?…' : ''}`.slice(0, ADDRESS_LABEL_CHARS);
  } catch {
    return url.slice(0, ADDRESS_LABEL_CHARS);
  }
}

/** list_tabs / switch_tab / open_tab. Only tabs of the chat's scope can be reached: the check is here, not in the prompt. */
async function tabTool(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  const scope = ctx.tabs;
  if (!scope) return { text: 'Only the current tab is available here.', error: true };
  try {
    if (name === 'list_tabs') {
      const tabs = await scope.list();
      return { text: `Your tabs (the only ones you can use):\n${TabScope.describe(tabs)}` };
    }
    let step: Step;
    let prefix: string;
    if (name === 'switch_tab') {
      const id = scope.resolve(args.tab);
      const tabs = await scope.list();
      if (id == null || !tabs.some((x) => x.id === id)) {
        return {
          text: `"${String(args.tab ?? '')}" is not one of your tabs. You can only use: ${tabs.map((x) => x.alias).join(', ')}. Other tabs, including the one the user is looking at, are off limits.`,
          error: true,
        };
      }
      scope.switchTo(id);
      step = { action: 'tab', value: scope.alias(id), url: tabs.find((x) => x.id === id)?.url };
      prefix = `Now working in ${scope.alias(id)}.`;
    } else if (name === 'close_tab') {
      const id = scope.resolve(args.tab);
      const tabs = await scope.list();
      if (id == null || !tabs.some((x) => x.id === id)) {
        return {
          text: `"${String(args.tab ?? '')}" is not one of your tabs. You can only use: ${tabs.map((x) => x.alias).join(', ')}.`,
          error: true,
        };
      }
      const closedAlias = scope.alias(id);
      await scope.close(id);
      step = { action: 'close_tab', value: closedAlias };
      prefix = `Closed ${closedAlias}. Now working in ${scope.alias(scope.current)}.`;
    } else {
      const url = String(args.url ?? '').trim();
      if (!url) return { text: 'open_tab needs a url.', error: true };
      const why = ctx.sites && siteRefusal(url, ctx.sites);
      if (why) return { text: `Not opened: ${why} Only the allowed sites can be opened.`, error: true };
      const before = scope.current;
      const id = await scope.open(url);
      // An allowed address can redirect elsewhere: the new tab is checked like a page after navigate.
      const off = ctx.sites && (await offSite(scope.browser(id), ctx.sites));
      if (off) return await closeOffSiteTab(ctx, scope, id, before, off);
      step = { action: 'tab', value: scope.alias(id), url: (await chrome.tabs.get(id).catch(() => null))?.url ?? url, opened: true };
      prefix = `Opened ${scope.alias(id)} and working in it now.`;
    }
    ctx.browser = scope.browser();
    const tab = await ctx.browser.tab();
    if (!isControllableUrl(tab.url)) return { text: `${prefix} It shows ${tab.url || 'an empty page'}, which cannot be controlled; use navigate to open a web page.`, step };
    return { ...(await withPage(ctx, prefix, false)), step };
  } catch (e) {
    return { text: `Error: ${(e as Error).message}`, error: true };
  }
}

/** open_tab landed outside the allowed sites: the tab is closed, work goes back to the tab before it, and the run stops. */
async function closeOffSiteTab(ctx: ToolContext, scope: TabScope, id: number, before: number, off: { url: string; why: string }): Promise<ToolOutput> {
  const closed = await scope.close(id).then(
    () => ' and was closed',
    () => '',
  );
  if (scope.has(before)) scope.switchTo(before);
  ctx.browser = scope.browser();
  return {
    text: `Stopped: the new tab went to ${off.url}, outside the allowed sites (${off.why})${closed}. The run ends here; tell the user what happened.`,
    error: true,
    fatal: true,
  };
}

/** The page after a tool call: a full snapshot, or (after an action, when allowed) only the lines that changed since the last full one. */
async function withPage(ctx: ToolContext, prefix: string, allowDelta: boolean): Promise<ToolOutput> {
  let snap: string;
  let captcha = false;
  let pageUrl = '';
  if (typeof ctx.browser.snapshot === 'function') {
    const raw = await ctx.browser.snapshot();
    snap = formatSnapshot(raw);
    captcha = !!raw.captcha;
    pageUrl = raw.url ?? '';
  } else {
    snap = await ctx.browser.snapshotText();
    pageUrl = /^URL:\s*(.+)$/m.exec(snap)?.[1]?.trim() ?? '';
  }
  const maskList = collectMaskSecrets(ctx);
  const images = ctx.vision ? [await ctx.browser.screenshot(maskList).catch(() => '')].filter(Boolean) : undefined;
  const memo = ctx.memo;
  // Store raw unmasked snapshot in memo so future diff baselines stay accurate; mask only what goes to the model.
  const delta = allowDelta && memo?.text && memo.tabId === ctx.browser.tabId ? diffSnapshot(memo.text, snap) : null;
  if (!delta && memo) {
    memo.tabId = ctx.browser.tabId;
    memo.text = snap;
  }
  const shown = maskList.length ? maskSecrets(delta ?? snap, maskList) : (delta ?? snap);
  const vaultHint = [vaultHintsForUrl(ctx.vault, pageUrl), identityHintForUrl(ctx.identity, pageUrl)].filter(Boolean).join('\n');
  const captchaHint =
    captcha && ctx.requestUserAction
      ? '\n\nNote: a CAPTCHA widget is visible on this page. Call request_user_action with reason "captcha" so the user can solve it.'
      : '';
  return {
    text: (prefix ? prefix + '\n\n' : '') + (vaultHint ? vaultHint + '\n\n' : '') + shown + captchaHint,
    images,
  };
}
