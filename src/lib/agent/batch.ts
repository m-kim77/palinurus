/**
 * Automation: a list of test cases run one after another on the target tab,
 * each in a fresh conversation, with a PASS/FAIL verdict parsed from the
 * model's answer and the page's own evidence (failed requests, JavaScript
 * errors) collected alongside, so a bug the model missed still shows up.
 */
import { BrowserController, isControllableUrl, webUrl } from '../browser/actions';
import { consoleLog } from '../browser/console';
import { debuggerManager } from '../browser/debugger';
import type { SnapshotMemo } from '../browser/delta';
import { dialogs } from '../browser/dialogs';
import { isNoiseRequest, networkLog, redactUrl, shortUrl } from '../browser/network';
import { newTabs } from '../browser/newtabs';
import type { FolderSource } from '../files/store';
import { createClient, type ChatMessage, type ProviderConfig } from '../providers';
import { thinkingOf } from '../providers/thinking';
import { appendUsageRecord, type RunReason } from '../usage/store';
import { buildSystemPrompt, runAgent } from './agent';
import { maskSecrets, secretRanges, type Step } from './steps';
import { pruneHistory } from './history';
import { t } from '../i18n';
import { hasKorean, buildUserTurn } from './prompt';
import { describeCall } from './tools';
import type { ToolGroupFlags } from './tool-defs';
import type { IdentityHint } from '../identity/profile';
import { expandSecretVariants, loadVaultEntries, rewriteVaultRefsForPrompt, type VaultEntry } from '../vault/store';
import { siteRefusal, type SitePolicy } from './sites';
import { readCaseDirectives } from './case-checks';
import { readOptionLines, type CaseOptions } from './case-options';
import { caseRequests, saveRequests, shouldSaveRequests, type SaveRequestsMode } from '../netruns/store';
import { replaySteps } from './replay';
import type { ResetMode } from './suites';

export { shownText, statusLabel, summarize, toHTML, toJSON, toMarkdown } from './batch-report';

export interface BatchCase {
  id: string;
  title: string;
  /** What the model reads: the case without its option lines. */
  text: string;
  /** The case's own "@옵션" lines, when it has any. */
  options?: CaseOptions;
  /** A problem in the option lines; the run reports it instead of starting. */
  optionError?: string;
}

export type CaseStatus = 'pending' | 'running' | 'pass' | 'fail' | 'unknown' | 'error' | 'stopped' | 'skipped';

export interface CaseResult {
  id: string;
  title: string;
  text: string;
  status: CaseStatus;
  /** The model's own last line, e.g. "결과: FAIL - 합계가 다름". */
  verdict: string;
  answer: string;
  steps: number;
  secs: number;
  tools: string[];
  /** Tool calls that returned an error. */
  toolErrors: string[];
  /** Requests that failed or got a 4xx/5xx during the case. */
  netErrors: string[];
  /** Uncaught exceptions / console.error during the case. */
  jsErrors: string[];
  error?: string;
  startUrl?: string;
  endUrl?: string;
  /** JPEG data URL of the page when the case ended; kept for cases that did not pass. */
  screenshot?: string;
  /** The browser actions that succeeded, for the Playwright export. */
  script?: Step[];
  /** Where values typed into password-like fields occur in `text`; reports and exports show them masked. */
  textMask?: [number, number][];
  /** True when all saved steps were replayed. The verdict may still use a model. */
  replayed?: boolean;
  /** Set when step replay could not complete and fell back to the LLM. */
  replayFallback?: string;
  /** Non-fatal warning recorded for the case (e.g. clear-site-data could not clear an uncontrollable start tab). */
  warning?: string;
  /** The saved set of this case's requests and console messages, when they were kept. */
  requestsId?: string;
  requestCount?: number;
}

const VAR_LINE = /^\s*@([\w.-]+)\s*=\s*(.*)$/;

export function substituteVars(text: string, varsSource = ''): string {
  const vars = new Map<string, string>();
  for (const src of [varsSource, text]) {
    for (const line of src.split(/\r\n?|\n/)) {
      const m = VAR_LINE.exec(line);
      if (m) vars.set(m[1], m[2].trim());
    }
  }
  return text.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (all, name: string) => vars.get(name) ?? all);
}

/**
 * Cases are separated by blank lines. "# …" lines are comments. A leading
 * "1." / "TC3:" / "- " marker is stripped from the title (the first line).
 * "@name = value" lines define variables used as {{name}} in any case
 * (credentials, URLs, test data), so a suite can be shared without editing every case.
 */
export function parseCases(text: string): BatchCase[] {
  const vars = new Map<string, string>();
  for (const line of text.split(/\r\n?|\n/)) {
    const m = VAR_LINE.exec(line);
    if (m) vars.set(m[1], m[2].trim());
  }
  const substitute = (s: string) => s.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (all, name: string) => vars.get(name) ?? all);
  const blocks = text
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)
    .map((b) =>
      b
        .split('\n')
        .filter((l) => !/^\s*(#|\/\/)/.test(l) && !VAR_LINE.test(l))
        .join('\n')
        .trim(),
    )
    .filter(Boolean);
  return blocks.flatMap((body) => {
    const { options, rest, error } = readOptionLines(substitute(body).split('\n'));
    const text = rest.join('\n').trim();
    // A block of nothing but option lines is not a case.
    if (!text) return [];
    const first = text.split('\n')[0].replace(/^\s*(?:[-*]|\d+[.)]|TC\s*\d+\s*[:.]|\[[^\]]*\])\s*/i, '').trim();
    const hasOptions = Object.keys(options).length > 0;
    return [{ title: first.length > 80 ? first.slice(0, 79) + '…' : first, text, ...(hasOptions ? { options } : {}), ...(error ? { optionError: error } : {}) }];
  }).map((c, i) => ({ id: `case-${i + 1}`, ...c }));
}

const VERDICT = /(?:결과|result|verdict)\s*[:：]?\s*[*`_]*\s*(PASS|FAIL)\b[*`_]*\s*(?:[-–—:]\s*(.*))?/gi;
/** A line that is a verdict, not a sentence quoting one: it starts with the label (after Markdown marks). */
const VERDICT_LINE = /^[\s>*_#`-]*(?:결과|result|verdict)\s*[:：]?\s*[*`_]*\s*(?:PASS|FAIL)\b/i;

/**
 * The verdict the prompt asks for: the last line that starts with "결과: PASS|FAIL" /
 * "Result: PASS|FAIL" (after Markdown marks), else a last line that ends with one ("… 결과: PASS").
 * A PASS/FAIL quoted inside a sentence does not count.
 */
export function parseVerdict(answer: string): { status: 'pass' | 'fail' | 'unknown'; line: string } {
  const lines = answer.split(/\r?\n/).filter((l) => l.replace(/[\s*_`]/g, ''));
  const lastMatch = (line: string) => {
    let m: RegExpExecArray | null = null;
    VERDICT.lastIndex = 0;
    for (let x = VERDICT.exec(line); x; x = VERDICT.exec(line)) m = x;
    return m;
  };
  const head = lines.findLast((l) => VERDICT_LINE.test(l));
  let m = head ? lastMatch(head) : null;
  if (!m) {
    const tail = lines.at(-1) ?? '';
    const x = lastMatch(tail);
    if (x && !tail.slice(x.index + x[0].length).replace(/[\s*_`.!。]/g, '')) m = x;
  }
  if (!m) return { status: 'unknown', line: '' };
  const status = m[1].toUpperCase() === 'PASS' ? 'pass' : 'fail';
  const reason = (m[2] ?? '').trim();
  return { status, line: `${status.toUpperCase()}${reason ? ` - ${reason}` : ''}` };
}

/**
 * The page's own evidence weighed against the model's verdict. Uncaught exceptions, 5xx responses
 * and requests that failed outright turn a PASS into a FAIL; 4xx responses and console.error output
 * may be what the case expects (a rejected login), so they only flag the PASS for a look.
 */
export function applyEvidence(
  v: { status: 'pass' | 'fail' | 'unknown'; line: string },
  ev: { serious: string[]; minor: string[] },
): { status: 'pass' | 'fail' | 'unknown'; line: string } {
  if (v.status !== 'pass') return v;
  if (ev.serious.length) {
    const first = ev.serious[0] + (ev.serious.length > 1 ? ` (+${ev.serious.length - 1})` : '');
    return { status: 'fail', line: t(`FAIL - 모델은 PASS로 판정했지만 실행 중 오류가 수집됐습니다: ${first}`, `FAIL - The model judged PASS, but errors were collected during the case: ${first}`) };
  }
  if (ev.minor.length) return { status: 'pass', line: `${v.line} ${t(`(수집된 오류 ${ev.minor.length}건 — 의도된 것인지 확인하세요)`, `(${ev.minor.length} error${ev.minor.length === 1 ? '' : 's'} collected — check they were expected)`)}` };
  return v;
}

export function casePrompt(c: BatchCase, directives = readCaseDirectives(c.text)): string {
  const { setup, steps } = directives;
  const lines = (setupLabel: string, testLabel: string) => setup.length ? [setupLabel, ...setup.map((s) => `- ${s}`), '', testLabel, ...steps] : steps;
  if (hasKorean(c.text)) {
    return [
      '다음 테스트 케이스를 이 페이지에서 직접 수행하고 결과를 판정해줘.',
      '',
      ...lines('먼저 수행할 준비 단계', '준비가 끝나면 수행할 테스트'),
      '',
      '실제 화면에서 확인한 내용, 네트워크 응답 상태(4xx/5xx), 페이지의 JavaScript 오류를 근거로 판정해. 기대 결과가 적혀 있지 않으면 "오류 없이 정상 동작하는가"를 기준으로 판정해. 눌러도 아무 반응이 없거나 오류 응답이 있으면 FAIL이야.',
      '마지막 줄에 "결과: PASS" 또는 "결과: FAIL - 이유" 형식으로 적어줘.',
    ].join('\n');
  }
  return [
    'Carry out the following test case on this page yourself and judge the outcome.',
    '',
    ...lines('Complete these setup steps first', 'Then run this test'),
    '',
    'Judge from what you actually see on the page, the network response statuses (4xx/5xx) and JavaScript errors reported after your actions. If no expected result is given, judge whether the feature works without errors. No reaction to a click, or an error response, means FAIL.',
    'End with a last line in the form "Result: PASS" or "Result: FAIL - reason".',
  ].join('\n');
}

export interface BatchOptions {
  cases: BatchCase[];
  /** Required for LLM runs and LLM fallback; optional when every case is replayed without an LLM. */
  provider?: ProviderConfig;
  tabId: number;
  folders: FolderSource[];
  /** None: no limit. */
  maxSteps?: number;
  attachPage: boolean;
  /** Navigate here before every case (empty: start each case where the previous one ended). */
  startUrl?: string;
  /** Leave the remaining cases unrun after the first one that does not pass. */
  stopOnFail?: boolean;
  /** Site limit for every case (also checked for startUrl). */
  sites?: SitePolicy;
  /** Tool groups (automation defaults qa: true, dev: false). */
  toolGroups?: ToolGroupFlags;
  /** Sites whose requests the request tools show unmasked. */
  rawRequestSites?: string[];
  /** Legacy flag: false disables QA tools. */
  linkCheck?: boolean;
  /** Unlocked vault entries (available via fill_saved and {{vault:key}} references). */
  vault?: VaultEntry[];
  /** Labels and sites of the identity profiles. A run has no one to ask, so fill_identity works only on pre-approved sites. */
  identity?: IdentityHint[];
  /** Optional pre-case reset strategy for this suite. */
  resetMode?: ResetMode;
  /** Setup instruction run once before all cases when resetMode === 'setup-once'. */
  setupCase?: string;
  /** Override for clearing site data in unit tests. */
  clearSiteData?: (origin: string) => Promise<void>;
  /** Saved passing scripts keyed by exact case text; when given, cases try LLM-free replay first. */
  replayScripts?: Map<string, Step[]>;
  /** Which cases keep their requests and console messages after the run (default: none). */
  saveRequests?: SaveRequestsMode;
  /** Shown next to the saved requests in the storage list. */
  suiteName?: string;
  /** Override for writing the saved requests (unit tests). */
  storeRequests?: typeof saveRequests;
  /** Override element polling timeout during replay (unit tests). */
  replayLocateTimeoutMs?: number;
  signal: AbortSignal;
  onUpdate: (results: CaseResult[]) => void;
}

const CLEAR_STORAGE_TYPES = 'cookies,local_storage,session_storage,indexeddb,cache_storage';

/** Clears cookies and web storage for an http(s) origin via CDP (reuses existing debugger permission). */
export async function clearOriginData(
  tabId: number,
  url: string | undefined,
  clearFn?: (origin: string) => Promise<void>,
): Promise<boolean> {
  if (!url) return false;
  let origin: string;
  try {
    const u = new URL(webUrl(url));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    origin = u.origin;
  } catch {
    return false;
  }
  if (clearFn) {
    await clearFn(origin);
    return true;
  }
  await debuggerManager.send(tabId, 'Storage.clearDataForOrigin', { origin, storageTypes: CLEAR_STORAGE_TYPES });
  return true;
}

/** Chrome can observe the document response even when the previous tab could not be debugged. */
async function loadStartPage(browser: BrowserController, url: string) {
  const event = chrome.webRequest.onResponseStarted;
  let response: { url: string; status: number } | undefined;
  const record = (details: chrome.webRequest.OnResponseStartedDetails) => {
    response = { url: details.url, status: details.statusCode };
  };
  event.addListener(record, { tabId: browser.tabId, urls: ['<all_urls>'], types: ['main_frame'] });
  try {
    await browser.navigate(url);
    await browser.settle();
    return response;
  } finally {
    event.removeListener(record);
  }
}

export async function runBatch(opts: BatchOptions): Promise<CaseResult[]> {
  const results: CaseResult[] = opts.cases.map((c) => ({
    id: c.id,
    title: c.title,
    text: c.text,
    status: 'pending',
    verdict: '',
    answer: '',
    steps: 0,
    secs: 0,
    tools: [],
    toolErrors: [],
    netErrors: [],
    jsErrors: [],
  }));
  const emit = () => opts.onUpdate(results.map((r) => ({ ...r })));
  const client = opts.provider ? createClient(opts.provider) : undefined;
  const vision = !!opts.provider?.vision;
  const browser = new BrowserController(opts.tabId, opts.signal);
  dialogs.begin(opts.tabId);
  newTabs.begin(opts.tabId);
  try {
    if (opts.resetMode === 'setup-once' && opts.setupCase?.trim() && opts.cases.length > 0 && !opts.signal.aborted) {
      if (!client || !opts.provider) throw new Error(t('준비 케이스 실행에는 연결된 LLM이 필요합니다.', 'A connected LLM is required to run the setup case.'));
      const setupRaw = opts.setupCase.trim();
      const rawSetupDir = readCaseDirectives(setupRaw);
      if (rawSetupDir.error) throw new Error(`${t('준비 케이스 오류', 'Setup case error')}: ${rawSetupDir.error}`);
      const setupStart = rawSetupDir.startUrl ?? opts.startUrl;
      await debuggerManager.attach(opts.tabId).catch(() => {});
      if (setupStart) {
        const why = opts.sites && siteRefusal(setupStart, opts.sites);
        if (why) throw new Error(`${t('준비 케이스 시작 주소가 사이트 제한 밖입니다', 'Setup start URL is outside the site limit')}: ${why}`);
        try {
          await loadStartPage(browser, setupStart);
        } catch (e) {
          if (opts.signal.aborted) {
            for (const r of results) r.status = 'stopped';
            emit();
            return results;
          }
          throw e;
        }
      }
      const setupUrl = (await browser.tab()).url;
      const landedSetupWhy = opts.sites && setupUrl ? siteRefusal(setupUrl, opts.sites) : undefined;
      if (landedSetupWhy) throw new Error(`${t('준비 케이스 주소가 사이트 제한 밖입니다', 'Setup URL is outside the site limit')}: ${landedSetupWhy}`);
      await debuggerManager.attach(opts.tabId).catch(() => {});
      await debuggerManager.setFocusEmulation(opts.tabId, true);
      const setupSecrets = new Set<string>();
      const safeSetup = rewriteVaultRefsForPrompt(setupRaw, opts.vault, setupUrl);
      const setupDir = readCaseDirectives(safeSetup);
      const setupMemo: SnapshotMemo = {};
      const setupCaseObj: BatchCase = { id: 'setup', title: 'Setup', text: safeSetup };
      const setupTurn = await buildUserTurn({
        browser,
        tabUrl: setupUrl,
        attachPage: opts.attachPage,
        vision,
        attachments: [],
        text: casePrompt(setupCaseObj, setupDir),
        memo: setupMemo,
        vault: opts.vault,
        activeSecrets: setupSecrets,
      }).catch((e) => {
        if (opts.signal.aborted) return null;
        throw e;
      });
      if (!setupTurn || opts.signal.aborted) {
        for (const r of results) r.status = 'stopped';
        emit();
        return results;
      }
      const setupHistory: ChatMessage[] = [{ role: 'user', content: setupTurn.content, images: setupTurn.images.length ? setupTurn.images : undefined }];
      let setupAnswer = '';
      let setupError: string | undefined;
      let setupReason = '';
      await runAgent({
        client,
        contextLimit: opts.provider.numCtx || (opts.provider.kind === 'ollama' ? 16384 : undefined),
        ctx: {
          browser,
          folders: opts.folders,
          vision,
          signal: opts.signal,
          memo: setupMemo,
          sites: opts.sites,
          toolGroups: { qa: opts.toolGroups?.qa ?? (opts.linkCheck !== false), dev: false },
          rawRequestSites: opts.rawRequestSites,
          vault: opts.vault,
          identity: opts.identity,
          activeSecrets: setupSecrets,
        },
        history: setupHistory,
        maxSteps: opts.maxSteps,
        signal: opts.signal,
        onEvent: (e) => {
          if (e.type === 'assistant' && e.content) setupAnswer = e.content;
          if (e.type === 'tool-end' && e.output.secretValue) setupSecrets.add(e.output.secretValue);
          if (e.type === 'done') {
            setupReason = e.reason;
            if (e.reason === 'error') setupError = e.error || t('알 수 없는 오류', 'Unknown error');
          }
        },
      });
      if (opts.signal.aborted || setupReason === 'aborted' || setupReason === 'declined') {
        for (const r of results) r.status = 'stopped';
        emit();
        return results;
      }
      if (setupError) throw new Error(`${t('준비 케이스 실패', 'Setup case failed')}: ${maskSecrets(setupError, setupSecrets)}`);
      if (setupReason === 'max-steps') throw new Error(t('준비 케이스가 최대 단계에 도달해 완료되지 않았습니다.', 'Setup case reached the step limit without finishing.'));
      if (setupReason === 'repeating') throw new Error(t('준비 케이스가 같은 동작을 반복해 중단되었습니다.', 'Setup case stopped because it kept repeating the same action.'));
      const setupVerdict = parseVerdict(setupAnswer);
      if (setupVerdict.status === 'fail') {
        throw new Error(`${t('준비 케이스 실패', 'Setup case failed')}: ${maskSecrets(setupVerdict.line, setupSecrets)}`);
      }
      for (const check of setupDir.checks) {
        const ok = await browser.checkCase(check).catch((e) => {
          if (opts.signal.aborted) return undefined;
          throw e;
        });
        if (opts.signal.aborted) {
          for (const r of results) r.status = 'stopped';
          emit();
          return results;
        }
        if (ok === false) {
          throw new Error(t('준비 케이스의 검증 조건이 실패했습니다.', 'A verification check in the setup case failed.'));
        }
      }
      if (setupVerdict.status === 'unknown' && setupDir.checks.length === 0) {
        throw new Error(t('준비 케이스에서 완료 판정(PASS)을 받지 못했습니다.', 'Setup case did not return a PASS verdict.'));
      }
    }
    emit();
    const prepareStartPage = async (startUrl: string | undefined, resetMode: ResetMode | undefined): Promise<{ startResponse?: { url: string; status: number }; landedUrl?: string; resetWarning?: string }> => {
      await debuggerManager.attach(opts.tabId).catch(() => {});
      if (startUrl) {
        const why = opts.sites && siteRefusal(startUrl, opts.sites);
        if (why) throw new Error(`${t('시작 주소가 사이트 제한 밖입니다', 'The start URL is outside the site limit')}: ${why}`);
      }
      let startResponse: { url: string; status: number } | undefined;
      let resetWarning: string | undefined;
      if (resetMode === 'clear-site-data') {
        const currentUrl = (await browser.tab().catch(() => ({ url: undefined }))).url;
        const resetTarget = startUrl ?? currentUrl;
        const resetWhy = opts.sites && resetTarget ? siteRefusal(resetTarget, opts.sites) : undefined;
        if (resetWhy) throw new Error(`${t('현재 주소가 사이트 제한 밖입니다', 'The target URL is outside the site limit')}: ${resetWhy}`);
        const canAttachNow = !startUrl || isControllableUrl(currentUrl) || !!opts.clearSiteData;
        if (canAttachNow) {
          const cleared = await clearOriginData(opts.tabId, resetTarget, opts.clearSiteData);
          if (!cleared) {
            resetWarning = t(
              `사이트 데이터를 지우지 못했습니다: 현재 탭(${currentUrl || '빈 탭'})은 제어할 수 없는 페이지입니다.`,
              `Could not clear site data: current tab (${currentUrl || 'empty tab'}) cannot be controlled.`,
            );
          }
          if (startUrl) {
            startResponse = await loadStartPage(browser, startUrl);
          } else if (cleared) {
            await browser.reload();
            await browser.settle();
          }
        } else if (startUrl) {
          // Current tab is non-debuggable (e.g. chrome://newtab): navigate first, then clear origin and reload cleanly.
          await loadStartPage(browser, startUrl);
          await clearOriginData(opts.tabId, startUrl, opts.clearSiteData);
          startResponse = await loadStartPage(browser, startUrl);
        }
      } else {
        startResponse = startUrl ? await loadStartPage(browser, startUrl) : undefined;
      }
      const landedUrl = (await browser.tab()).url;
      const landedWhy = opts.sites && landedUrl ? siteRefusal(landedUrl, opts.sites) : undefined;
      if (landedWhy) throw new Error(`${t('시작 주소가 사이트 제한 밖으로 이동했습니다', 'The start URL went outside the site limit')}: ${landedWhy}`);
      await debuggerManager.attach(opts.tabId).catch(() => {});
      await debuggerManager.setFocusEmulation(opts.tabId, true);
      return { startResponse, landedUrl, resetWarning };
    };

    for (let i = 0; i < opts.cases.length; i++) {
      const c = opts.cases[i];
      const r = results[i];
      if (opts.signal.aborted) {
        r.status = 'stopped';
        emit();
        continue;
      }
      // Left out of a full run by its own "@옵션 건너뛰기" line.
      if (c.options?.skip) {
        r.status = 'skipped';
        emit();
        continue;
      }
      r.status = 'running';
      emit();
      const caseStart = Date.now();
      let t0 = Date.now();
      const secrets = new Set<string>();
      let handledByReplay = false;
      let reason = '';
      let caseLlmCalls = 0;
      let casePromptTokens = 0;
      let caseOutputTokens = 0;
      let caseMeasuredOutput = 0;
      let caseMeasuredEvalMs = 0;
      let caseOutputEst = false;
      let caseFirstTtftMs: number | undefined;
      let caseEvalMs = 0;
      try {
        if (c.optionError) throw new Error(c.optionError);
        const rawDirectives = readCaseDirectives(c.text);
        if (rawDirectives.error) throw new Error(rawDirectives.error);
        // The case's own options win over the suite's start address and reset.
        const startUrl = c.options?.startUrl ?? rawDirectives.startUrl ?? opts.startUrl;
        const resetMode = c.options?.reset ?? opts.resetMode;
        let { startResponse, landedUrl, resetWarning } = await prepareStartPage(startUrl, resetMode);
        r.startUrl = landedUrl;
        if (resetWarning) r.warning = resetWarning;
        // Rewrite {{vault:key}} BEFORE parsing directives so both replay and LLM get expanded snippets in checks.
        let safeText = rewriteVaultRefsForPrompt(c.text, opts.vault, r.startUrl);
        let directives = readCaseDirectives(safeText);

        // Try LLM-free replay first when replayScripts was provided.
        let runError: string | undefined;
        let v: { status: 'pass' | 'fail' | 'unknown'; line: string } = { status: 'unknown', line: '' };
        let checks = directives.checks;
        let replayChecksDone = false;
        let replayProgressNote = '';
        const savedScript = opts.replayScripts?.get(c.text);
        const fallbackStartUrl = startUrl ?? (resetMode === 'clear-site-data' && !resetWarning ? landedUrl : undefined);
        let fallbackRecording: Step[] | undefined;

        const fallbackToLlm = async (fallbackReason: string, completedSteps: number) => {
          if (!client || !opts.provider) {
            throw new Error(
              t(
                `재실행 실패 (${fallbackReason}) — 폴백할 LLM 모델이 연결되어 있지 않습니다.`,
                `Replay failed (${fallbackReason}) and no LLM model is connected for fallback.`,
              ),
            );
          }
          r.replayFallback = fallbackReason;
          r.tools = [];
          r.steps = 0;
          r.script = savedScript;
          t0 = Date.now();
          if (fallbackStartUrl) {
            ({ startResponse, landedUrl, resetWarning } = await prepareStartPage(fallbackStartUrl, resetMode));
            r.startUrl = landedUrl;
            if (resetWarning) r.warning = resetWarning;
            fallbackRecording = [];
            replayProgressNote = hasKorean(c.text)
              ? `\n\n(자동 재실행에서 ${completedSteps}단계 진행 후 실패했습니다(${fallbackReason}). 시작 페이지를 다시 열었습니다. 전체 케이스를 처음부터 수행하세요.)`
              : `\n\n(Replay completed ${completedSteps} step(s) before failing (${fallbackReason}). The start page was reopened. Run the whole case from the beginning.)`;
          } else {
            r.startUrl = (await browser.tab().catch(() => ({ url: r.startUrl }))).url;
            replayProgressNote = hasKorean(c.text)
              ? `\n\n(자동 재실행에서 ${completedSteps}단계 진행 후 실패했습니다(${fallbackReason}). 현재 페이지 상태를 확인하고 남은 단계를 완료하세요.)`
              : `\n\n(Replay completed ${completedSteps} step(s) before failing (${fallbackReason}). Check the current page state and finish the remaining steps.)`;
          }
          safeText = rewriteVaultRefsForPrompt(c.text, opts.vault, r.startUrl);
          directives = readCaseDirectives(safeText);
          checks = directives.checks;
        };

        if (opts.replayScripts) {
          if (savedScript?.length) {
            const outcome = await replaySteps({
              browser,
              steps: savedScript,
              sites: opts.sites,
              vault: opts.vault,
              // Filling a saved value is vault use: it reads the live vault and counts as activity.
              resolveVault: () => loadVaultEntries(Date.now(), { touch: true }),
              signal: opts.signal,
              locateTimeoutMs: opts.replayLocateTimeoutMs,
              onStep: (label) => {
                r.tools.push(label);
                r.steps = r.tools.length;
                emit();
              },
            });
            for (const s of outcome.secrets) secrets.add(s);
            if (outcome.aborted || opts.signal.aborted) {
              handledByReplay = true;
              reason = 'aborted';
            } else if (outcome.siteViolation) {
              // Never fall back to LLM after a site-policy escape.
              throw new Error(outcome.fallbackReason ?? t('사이트 제한 밖으로 이동했습니다.', 'Navigation left the allowed sites.'));
            } else if (outcome.riskyBlocked) {
              // Unattended replay cannot ask confirmation: stop this case and report why.
              handledByReplay = true;
              reason = 'error';
              v = { status: 'fail', line: `FAIL - ${outcome.fallbackReason ?? t('무인 재생 중 위험 동작을 건너뛰었습니다.', 'Skipped a risky action during unattended replay.')}` };
            } else if (outcome.ok) {
              if (checks.length > 0) {
                const failed: number[] = [];
                for (const [index, check] of checks.entries()) {
                  if ((await browser.checkCase(check)) === false) failed.push(index + 1);
                }
                if (opts.signal.aborted) {
                  handledByReplay = true;
                  reason = 'aborted';
                } else if (failed.length) {
                  const summary = t(`검증 실패 (${failed.join(', ')}번)`, `Checks failed (${failed.join(', ')})`);
                  if (fallbackStartUrl && client && opts.provider) {
                    await fallbackToLlm(summary, outcome.completedSteps);
                  } else {
                    handledByReplay = true;
                    replayChecksDone = true;
                    r.replayed = true;
                    r.script = savedScript;
                    reason = 'answer';
                    v = { status: 'fail', line: `FAIL - ${summary}` };
                  }
                } else {
                  handledByReplay = true;
                  replayChecksDone = true;
                  r.replayed = true;
                  r.script = savedScript;
                  reason = 'answer';
                  v = {
                    status: 'pass',
                    line: `${t('PASS - 재실행 통과 (LLM 미사용)', 'PASS - Replayed without LLM')} · ${t(`검증 ${checks.length}개 통과`, `${checks.length} checks passed`)}`,
                  };
                }
              } else if (client && opts.provider) {
                // No Check: lines — ask the LLM once to judge the resulting page against the case text.
                handledByReplay = true;
                r.replayed = true;
                r.script = savedScript;
                reason = 'answer';
                const rawSnap = await browser.snapshotText().catch(() => '');
                const maskSet = new Set<string>(secrets);
                if (opts.vault) for (const e of opts.vault) if (e.kind === 'secret' && e.value) maskSet.add(e.value);
                const maskList = expandSecretVariants(maskSet);
                const safeSnap = maskList.length ? maskSecrets(rawSnap, maskList) : rawSnap;
                const verifyPrompt = hasKorean(c.text)
                  ? `다음 테스트 케이스의 저장된 단계를 재실행했습니다. 현재 페이지 상태를 보고 케이스가 통과했는지 판정하세요.\n\n테스트 케이스:\n${safeText}\n\n현재 페이지:\n${safeSnap}\n\n마지막 줄에 "결과: PASS" 또는 "결과: FAIL - 이유" 형식으로 적어줘.`
                  : `Recorded steps for the following test case were replayed. Judge from the current page whether the test passed.\n\nTest case:\n${safeText}\n\nCurrent page:\n${safeSnap}\n\nEnd with a last line: "Result: PASS" or "Result: FAIL - reason".`;
                const v0 = Date.now();
                caseLlmCalls += 1;
                const res = await client
                  .chat(
                    [
                      { role: 'system', content: buildSystemPrompt({ folders: opts.folders, vision: false }) },
                      { role: 'user', content: verifyPrompt },
                    ],
                    [],
                    opts.signal,
                  )
                  .catch(() => null);
                if (res) {
                  if (res.promptTokens != null) casePromptTokens += res.promptTokens;
                  const vGenMs = res.evalMs ?? (res.ttftMs != null ? Math.max(1, Date.now() - v0 - res.ttftMs) : undefined);
                  if (res.outputTokens != null) {
                    caseOutputTokens += res.outputTokens;
                    if (vGenMs != null && vGenMs > 0) {
                      caseMeasuredOutput += res.outputTokens;
                      caseMeasuredEvalMs += vGenMs;
                    }
                  } else if (res.content.length) {
                    caseOutputTokens += Math.max(1, Math.round(res.content.length / 4));
                    caseOutputEst = true;
                  }
                  if (vGenMs != null && vGenMs > 0) caseEvalMs += vGenMs;
                  r.answer = res.content;
                  v = parseVerdict(res.content);
                }
                if (v.status === 'unknown') {
                  v = { status: 'unknown', line: t('UNVERIFIED - 모델이 PASS/FAIL 판정을 내리지 못했습니다.', 'UNVERIFIED - Model did not return a PASS/FAIL verdict.') };
                }
              } else {
                // No Check: lines and no LLM connected: never auto-PASS without verification.
                handledByReplay = true;
                r.replayed = true;
                r.script = savedScript;
                reason = 'answer';
                v = {
                  status: 'unknown',
                  line: t('UNVERIFIED - Check 조건이 없고 판정할 LLM 모델이 연결되어 있지 않습니다.', 'UNVERIFIED - No Check assertions and no LLM model connected to verify.'),
                };
              }
            } else {
              // Replay failed mechanically (UI changed / missing element / unreplayable step): fall back to LLM.
              await fallbackToLlm(outcome.fallbackReason ?? 'error', outcome.completedSteps);
            }
          } else {
            if (!client || !opts.provider) {
              throw new Error(t('저장된 실행 단계가 없고 연결된 LLM이 없습니다.', 'No saved steps for this case and no LLM is connected.'));
            }
            r.replayFallback = t('저장된 단계 없음', 'No saved steps');
          }
        }

        if (!handledByReplay) {
          if (!client || !opts.provider) {
            throw new Error(t('설정 탭에서 먼저 모델을 연결하세요.', 'Connect a model in the Settings tab first.'));
          }
          const memo: SnapshotMemo = {}; // each case is a fresh conversation
          const safeCase: BatchCase = { ...c, text: safeText };
          const turn = await buildUserTurn({
            browser,
            tabUrl: r.startUrl,
            attachPage: opts.attachPage,
            vision,
            attachments: [],
            text: casePrompt(safeCase, directives) + replayProgressNote,
            memo,
            vault: opts.vault,
            activeSecrets: secrets,
          });
          const history: ChatMessage[] = [{ role: 'user', content: turn.content, images: turn.images.length ? turn.images : undefined }];
          let finalText = '';
          const toolIndex = new Map<string, number>();
          await runAgent({
            client,
            contextLimit: opts.provider.numCtx || (opts.provider.kind === 'ollama' ? 16384 : undefined),
            ctx: {
              browser,
              folders: opts.folders,
              vision,
              signal: opts.signal,
              memo,
              sites: opts.sites,
              toolGroups: { qa: opts.toolGroups?.qa ?? (opts.linkCheck !== false), dev: false },
          rawRequestSites: opts.rawRequestSites,
              vault: opts.vault,
              identity: opts.identity,
              activeSecrets: secrets,
            },
            history,
            maxSteps: opts.maxSteps,
            signal: opts.signal,
            onEvent: (e) => {
              if (e.type === 'assistant') {
                caseLlmCalls += 1;
                if (e.promptTokens != null) casePromptTokens += e.promptTokens;
                const genMs = e.evalMs ?? (e.ttftMs != null ? Math.max(1, e.ms - e.ttftMs) : undefined);
                if (e.outputTokens != null) {
                  caseOutputTokens += e.outputTokens;
                  if (genMs != null && genMs > 0) {
                    caseMeasuredOutput += e.outputTokens;
                    caseMeasuredEvalMs += genMs;
                  }
                } else {
                  const chars = e.content.length + (e.reasoning?.length ?? 0) + (e.toolCalls.length ? JSON.stringify(e.toolCalls).length : 0);
                  if (chars > 0) {
                    caseOutputTokens += Math.max(1, Math.round(chars / 4));
                    caseOutputEst = true;
                  }
                }
                if (e.ttftMs != null && caseFirstTtftMs == null) caseFirstTtftMs = e.ttftMs;
                if (genMs != null && genMs > 0) caseEvalMs += genMs;
                if (e.content) finalText = e.content;
              }
              if (e.type === 'tool-start') {
                toolIndex.set(e.call.id, r.tools.length);
                r.tools.push(describeCall(e.call.name, e.call.arguments));
                r.steps = r.tools.length;
                emit();
              }
              // A typed secret is masked in the label once the action knows its field.
              if (e.type === 'tool-end' && e.output.label && toolIndex.has(e.call.id)) r.tools[toolIndex.get(e.call.id)!] = e.output.label;
              if (e.type === 'tool-end' && e.output.secretValue) secrets.add(e.output.secretValue);
              if (e.type === 'tool-end' && e.output.error) r.toolErrors.push(`${e.output.label ?? describeCall(e.call.name, e.call.arguments)}: ${e.output.text.split('\n')[0].slice(0, 160)}`);
              if (e.type === 'tool-end' && !e.output.error && e.output.step) {
                if (fallbackRecording) fallbackRecording.push(e.output.step);
                else if (!savedScript?.length) (r.script ??= []).push(e.output.step);
              }
              if (e.type === 'done') {
                reason = e.reason;
                if (e.reason === 'error') runError = e.error;
              }
            },
          });
          r.answer = finalText;
          v = parseVerdict(finalText);
          if (v.status === 'unknown' && reason === 'answer' && !opts.signal.aborted) {
            // Some models forget the verdict line; one short follow-up (no tools) beats losing the case.
            const ask = t('위 테스트의 판정을 "결과: PASS" 또는 "결과: FAIL - 이유" 한 줄로만 적어줘.', 'Give the verdict for the test above as a single line: "Result: PASS" or "Result: FAIL - reason".');
            const f0 = Date.now();
            const res = await client
              .chat([{ role: 'system', content: buildSystemPrompt({ folders: opts.folders, vision }) }, ...pruneHistory(history), { role: 'user', content: ask }], [], opts.signal)
              .catch(() => null);
            if (res) {
              caseLlmCalls += 1;
              if (res.promptTokens != null) casePromptTokens += res.promptTokens;
              const fGenMs = res.evalMs ?? (res.ttftMs != null ? Math.max(1, Date.now() - f0 - res.ttftMs) : undefined);
              if (res.outputTokens != null) {
                caseOutputTokens += res.outputTokens;
                if (fGenMs != null && fGenMs > 0) {
                  caseMeasuredOutput += res.outputTokens;
                  caseMeasuredEvalMs += fGenMs;
                }
              } else if (res.content.length) {
                caseOutputTokens += Math.max(1, Math.round(res.content.length / 4));
                caseOutputEst = true;
              }
              if (fGenMs != null && fGenMs > 0) caseEvalMs += fGenMs;
            }
            if (res?.content) {
              const again = parseVerdict(res.content);
              if (again.status !== 'unknown') {
                v = again;
                r.answer = `${finalText}\n\n${res.content.trim()}`;
              }
            }
          }
        }
        if (!replayChecksDone && checks.length && !runError && (reason === 'answer' || reason === 'max-steps' || reason === 'repeating')) {
          const failed: number[] = [];
          for (const [index, check] of checks.entries()) {
            if (await browser.checkCase(check) === false) failed.push(index + 1);
          }
          if (failed.length) {
            const summary = t(`검증 실패 (${failed.join(', ')}번)`, `Checks failed (${failed.join(', ')})`);
            v = { status: 'fail', line: v.status === 'fail' ? `${v.line} · ${summary}` : `FAIL - ${summary}` };
          } else if (v.line && !opts.signal.aborted) {
            v.line += ` · ${t(`검증 ${checks.length}개 통과`, `${checks.length} checks passed`)}`;
          }
        }
        r.endUrl = (await browser.tab().catch(() => ({ url: '' }))).url;
        // By time, not by position: the log drops its oldest entries when full and can be cleared mid-run.
        const bad = networkLog.entries.filter(
          (e) =>
            e.tabId === opts.tabId &&
            e.startedAt >= t0 &&
            !['Image', 'Font', 'Stylesheet', 'Media', 'Script'].includes(e.resourceType) &&
            !isNoiseRequest(e.url, { errorText: e.errorText, pageUrl: r.startUrl }) &&
            (e.failed || (e.status ?? 0) >= 400),
        );
        const describeNet = (e: (typeof bad)[number]) => `${e.method} ${shortUrl(redactUrl(e.url), 80)} → ${e.failed ? `FAILED ${e.errorText ?? ''}` : e.status}`;
        r.netErrors = bad.map(describeNet);
        const errors = consoleLog.since(opts.tabId, t0).filter((e) => e.level === 'error');
        r.jsErrors = [...new Set(errors.map((e) => e.text))];
        const aborted = (e: (typeof bad)[number]) => !!e.failed && /^(net::ERR_ABORTED|canceled)$/i.test((e.errorText ?? '').trim());
        const seriousNet = bad.filter((e) => (e.failed && !aborted(e)) || (e.status ?? 0) >= 500).map(describeNet);
        const sr = startResponse;
        if (sr && sr.status >= 400 && !bad.some((e) => e.resourceType === 'Document' && e.url === sr.url && e.status === sr.status)) {
          const evidence = `GET ${shortUrl(redactUrl(sr.url), 80)} → ${sr.status}`;
          r.netErrors.unshift(evidence);
          if (sr.status >= 500) seriousNet.unshift(evidence);
        }
        const exceptions = [...new Set(errors.filter((e) => e.source === 'exception').map((e) => e.text))];
        v = applyEvidence(v, {
          serious: [...exceptions, ...seriousNet],
          minor: [...r.netErrors.filter((x) => !seriousNet.includes(x)), ...r.jsErrors.filter((x) => !exceptions.includes(x))],
        });
        r.verdict = v.line;
        if (opts.signal.aborted || reason === 'aborted' || reason === 'declined') r.status = 'stopped';
        else if (runError) {
          r.status = 'error';
          r.error = runError;
        } else if (reason === 'max-steps' && v.status === 'unknown') {
          r.status = 'error';
          r.error = t(`최대 단계(${opts.maxSteps})에 도달해 판정하지 못했습니다.`, `Reached the maximum of ${opts.maxSteps} steps without a verdict.`);
        } else if (reason === 'repeating' && v.status === 'unknown') {
          r.status = 'error';
          r.error = t('AI가 같은 동작을 같은 결과로 반복해서 멈췄고, 판정하지 못했습니다.', 'Stopped without a verdict: the AI kept doing the same thing with the same result.');
        } else r.status = v.status;
        if (r.status === 'pass' && reason === 'answer' && !r.toolErrors.length && fallbackRecording?.length) {
          r.script = fallbackRecording;
        }
      } catch (e) {
        r.status = opts.signal.aborted ? 'stopped' : 'error';
        r.error = (e as Error).message;
      }
      // Record usage for every attempted case (including thrown errors and aborted replays).
      const usedReplayOnly = caseLlmCalls === 0 && (handledByReplay || (opts.replayScripts && !opts.provider));
      const caseTotalMs = Date.now() - t0;
      const caseReason: RunReason = r.replayed
        ? 'replay'
        : r.status === 'stopped'
          ? 'aborted'
          : r.status === 'error'
            ? 'error'
            : reason === 'max-steps' || reason === 'repeating' || reason === 'aborted' || reason === 'error' || reason === 'declined'
              ? reason
              : 'answer';
      const tps =
        caseMeasuredOutput > 0 && caseMeasuredEvalMs > 0
          ? caseMeasuredOutput / (caseMeasuredEvalMs / 1000)
          : caseOutputEst && caseOutputTokens > 0 && caseEvalMs > 0
            ? caseOutputTokens / (caseEvalMs / 1000)
            : undefined;
      appendUsageRecord({
        id: typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `auto-${Date.now()}-${i}`,
        at: Date.now(),
        source: 'automation',
        providerKind: usedReplayOnly ? 'replay' : (opts.provider?.kind ?? 'openai'),
        model: usedReplayOnly ? 'replay (no LLM)' : (opts.provider?.model || opts.provider?.name || 'unknown'),
        thinking: usedReplayOnly ? 'off' : (opts.provider ? (thinkingOf(opts.provider) ?? 'default') : 'default'),
        llmCalls: caseLlmCalls,
        toolCalls: r.steps,
        promptTokens: casePromptTokens,
        outputTokens: caseOutputTokens,
        ...(caseOutputEst ? { estimatedOutput: true } : {}),
        totalMs: caseTotalMs,
        ...(caseFirstTtftMs != null ? { ttftMs: caseFirstTtftMs } : {}),
        ...(tps != null ? { tokPerSec: tps } : {}),
        reason: caseReason,
        ...(r.status !== 'stopped' ? { passed: r.status === 'pass' } : {}),
      }).catch(() => {});
      // Keep the original case for reruns and mask the report even when the run ends with an error.
      const rawSecrets = new Set<string>(secrets);
      if (opts.vault) {
        for (const e of opts.vault) if (e.kind === 'secret' && e.value) rawSecrets.add(e.value);
      }
      const allSecrets = new Set<string>(expandSecretVariants(rawSecrets));
      if (allSecrets.size) {
        const mask = (s: string) => maskSecrets(s, allSecrets);
        r.textMask = secretRanges(r.text, allSecrets);
        r.title = mask(r.title);
        r.answer = mask(r.answer);
        r.verdict = mask(r.verdict);
        r.tools = r.tools.map(mask);
        r.toolErrors = r.toolErrors.map(mask);
        r.netErrors = r.netErrors.map(mask);
        r.jsErrors = r.jsErrors.map(mask);
        if (r.error) r.error = mask(r.error);
        if (r.replayFallback) r.replayFallback = mask(r.replayFallback);
        if (r.warning) r.warning = mask(r.warning);
      }
      if (shouldSaveRequests(opts.saveRequests ?? 'off', r.status)) {
        const entries = caseRequests(networkLog.entries, opts.tabId, caseStart);
        const lines = consoleLog.since(opts.tabId, caseStart);
        if (entries.length || lines.length) {
          try {
            const saved = await (opts.storeRequests ?? saveRequests)({
              title: r.title,
              suiteName: opts.suiteName,
              status: r.status,
              entries,
              console: lines,
              mask: allSecrets.size ? (s) => maskSecrets(s, allSecrets) : undefined,
            });
            r.requestsId = saved.id;
            r.requestCount = saved.requestCount;
          } catch (e) {
            // The verdict stands; only the evidence could not be kept.
            r.warning = [r.warning, t(`요청을 저장하지 못했습니다: ${(e as Error).message}`, `Could not save the requests: ${(e as Error).message}`)].filter(Boolean).join(' · ');
          }
        }
      }
      r.startUrl = r.startUrl && redactUrl(r.startUrl);
      r.endUrl = r.endUrl && redactUrl(r.endUrl);
      r.secs = Math.round((Date.now() - t0) / 100) / 10;
      emit();
      if (!opts.signal.aborted && ['fail', 'error', 'unknown'].includes(r.status)) {
        // What the page looked like when the case ended: evidence for the report (masking secrets).
        const shotSecrets = new Set<string>(secrets);
        if (opts.vault) for (const e of opts.vault) if (e.kind === 'secret' && e.value) shotSecrets.add(e.value);
        r.screenshot = await browser.screenshot(shotSecrets).catch(() => undefined);
        emit();
        if (opts.stopOnFail) break;
      }
    }
  } finally {
    dialogs.end(opts.tabId);
    newTabs.end(opts.tabId);
    debuggerManager.setFocusEmulation(opts.tabId, false);
  }
  return results;
}
