import { SAVED_INFO_LOCKED_TEXT, SAVED_INFO_TOOLS, savedInfoLocked, withoutSavedInfo } from './saved-info-lock';
import { masksMissingFor, MASKS_UNAVAILABLE } from '../vault/personal';
import { PERSONAL_TOOLS, runPersonal, type PersonalAccess } from './personal-tools';
import { formatConsole } from '../browser/net-copy';
import type { ActivityReporter } from '../activity/activity';
import { listSavedRequests, loadSavedRequests } from '../netruns/store';
import { listRequestsText, requestDetailText, savedRunsText } from './request-tools';
import { FatalPageError, isControllableUrl, type BrowserController } from '../browser/actions';
import { formatSnapshot } from '../browser/format';
import { TabScope } from '../browser/tabscope';
import { t } from '../i18n';
import { debuggerManager } from '../browser/debugger';
import { canDiff, diffSnapshot, forgetSnapshot, rememberSnapshot, type SnapshotMemo } from '../browser/delta';
import { parsePageDetail, resolveDetail, snapshotOptions, type PageDetail } from '../read/detail';
import { MAX_IMAGE_BYTES } from '../read/image-source';
import { consoleLog } from '../browser/console';
import { networkLog, type NetEntry } from '../browser/network';
import { CAPTURES_DIR, getCaptureFile, hasCaptures, isCapturesPath, listCaptureEntries } from '../files/captures';
import { formatSize, isImageFile, isProbablyText, readTextFile, fileToDataUrl } from '../files/store';
import { readRevision, writeProjectFile } from '../files/write';
import { getFileWithRights, listFilesWithRights, type FolderRights, type RightedFolder } from '../files/rights';
import { parseBool } from './history';
import { normalizeTable, type TableData } from './table';
import { MASK, maskSecrets, type Step } from './steps';
import { identityHintForUrl } from '../identity/hints';
import type { IdentityConfirm } from '../identity/fill';
import type { IdentityHint } from '../identity/profile';
import { USER_MASKS_UNAVAILABLE, userMasksReady } from '../mask/user-rules';
import { collectMaskSecrets, vaultHintsForUrl, type VaultEntry } from '../vault/store';
import type { VaultUnlock } from './saved-fill';
import type { WebOptions } from '../web/search';
import { runWebTool } from '../web/tool';
import { siteRefusal, type SitePolicy } from './sites';
import { ACTIONS, answerOf, extrasText, OWN_LIMIT, performUntimed, stepWord } from './action';
import { checkBeforeAction, runTimed } from './timed-action';
import type { ActionClock } from '../browser/action-deadline';
import { stoppedWhileAsking } from './stopped';
import { offSite, siteLimitRefusal, siteLimitStop } from './site-guard';
import { maskContextOf, typedSecretMask } from '../mask/context';
import { policyFor, shown } from '../mask';
import { inspectRequestText } from './inspect-request';
import { fillFormTool, runStepsTool } from './run-steps-tool';
import { checkCaptcha, type CaptchaNotice, type CaptchaNoticeHandle } from './captcha-check';
import { askPageTool, type ReaderSetup } from './ask-tool';
import { devToolsEnabled, qaToolsEnabled, READ_ONLY, reconToolsEnabled, REQUEST_TOOL_NAMES, requestToolsEnabled, type ToolGroupFlags } from './tool-defs';
import { withLatestPolicy } from './live-policy';
import { resendRequestTool } from './resend-tool';
import { endpointMapTool, securityHeadersTool } from './recon-tools';
import { RECON_TOOL_NAMES } from './recon-defs';
import { reconDeepTool, RECON_DEEP_TOOLS } from './recon-deep-tools';
import { describeCall } from './tool-labels';
import { checkLinks } from './link-check';
import { getHtmlTool } from './html-tool';
import { listImagesTool, pageTextTool, searchTextTool, viewImagesTool } from './read-tools';
import { pageShot, screenshotTool } from './screenshot-tool';
import { viewHiddenTool } from './hidden-view-tool';
import { readFinishArgs, type FinishCall } from '../autopilot/judge';
import type { ResultColumn } from '../autopilot/types';
import { DELEGATE_TOOL_NAMES, REDELEGATION_REFUSED } from './delegated';

export { getToolDefs } from './tool-defs';
export { describeCall } from './tool-labels';

/** What a confirmation asks about: a risky click (or Enter), a local file going to a page, or JS evaluation. */
/** 'request': a resend that can change data; allowed once at a time, never for the session or the site. */
export type ConfirmKind = 'click' | 'upload' | 'eval' | 'request';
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
  /** The press is a step of a batch (run_steps, fill_form): which one, shown with the question. */
  step?: string;
}

/** Yes or no; or yes or no with a line for the tool result saying how the answer came about (auto-allowed, waited for the user). */
export type ConfirmAnswer = boolean | { ok: boolean; note?: string };

export interface ToolContext {
  personal?: PersonalAccess;
  /** The workspace (MCP session) the run belongs to: slow-tab entries carry it so the panel shows them on its screen. */
  workspace?: { lane: string; name: string };
  /** The tab actions apply to; with `tabs`, the scope's current tab (switch_tab and open_tab change it). */
  browser: BrowserController;
  /** The tabs a chat may use; absent = only `browser`'s tab (automation runs). */
  tabs?: TabScope;
  /** The folders this run may use, read each time a file tool runs. Absent: none. */
  folderRights?: FolderRights;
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
  /** The user chose to always allow evaluate_js (Settings → Safety and control): it runs without the question, where one could be asked. */
  evalAlwaysAllowed?: boolean;
  /**
   * Always asks before upload_file sends a local file to a page (even when confirmRisky is off);
   * wins over `confirm` for uploads. Absent with `confirm` in unattended runs, which upload unasked.
   */
  confirmUpload?: (what: string, host?: string, detail?: ConfirmDetail) => Promise<ConfirmAnswer>;
  /**
   * Interactive chat only: pauses the run so the user can log in, solve a CAPTCHA, complete 2FA, etc.
   * Absent in automation and MCP bridge runs, so request_user_action is not offered there.
   */
  requestUserAction?: (reason: UserActionReason, message: string, choices?: readonly string[]) => Promise<UserActionResult>;
  /** Settings for the web_search tool; absent = no web search (turned off, or an automation run). */
  web?: WebOptions;
  /** Look only: no clicking, typing or other changes to the page, and navigation stays on the site (AI test suggestions). */
  readOnly?: boolean;
  /** Site limit: pages outside it cannot be opened or acted on, and a run whose page leaves it stops. */
  sites?: SitePolicy;
  /** Optional tool groups: qa (check_links, check_accessibility, get_console, list_requests, get_request) and dev (evaluate_js). */
  toolGroups?: ToolGroupFlags;
  /** Sites whose requests get_request and list_requests show unmasked (the user's choice in Settings); also get_html's and the full snapshot's credential-like values. */
  rawRequestSites?: string[];
  /** How much a page snapshot shows (Settings → page detail); absent: standard. get_page's `detail` overrides it for one call. */
  pageDetail?: PageDetail;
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
  /** Asks the user for the vault password when fill_identity or fill_saved finds the vault locked; absent in unattended runs. */
  unlockVault?: VaultUnlock;
  /**
   * The user locked saved info for this run's workspace (workspaces §3.3), read at every call. True refuses the
   * vault fill tools and personal access, hides vault entries and hints; it never allows more than the vault does.
   */
  savedInfoLocked?: () => boolean;
  /** A vault exists but is locked: fill_saved is offered all the same, and opens it through `unlockVault`. */
  vaultLocked?: boolean;
  /** Secret values injected in this session; masked out of all subsequent tool outputs and screenshots. */
  activeSecrets?: Set<string>;
  /**
   * Every vault secret value this run has seen, kept after the vault locks or a refresh drops it. Mask-only:
   * it only grows, is never offered to the model and never fills anything.
   */
  seenSecrets?: Set<string>;
  /**
   * Values hidden for this turn only (the user's CAPTCHA answer): masked like activeSecrets while the
   * turn runs, never stored with the chat or its session, and cleared when the turn ends.
   */
  turnSecrets?: Set<string>;
  /**
   * Nobody is watching this run (autopilot): an address that reads like pay/delete/send is asked
   * about like such a button, and saved logins and identity profiles are not used.
   */
  unattended?: boolean;
  /**
   * Shows the user a notice about a CAPTCHA on the page (tab name, "Go to tab", Skip); absent in
   * unattended runs, which only tell the model. The call waits for the challenge to go away.
   */
  captchaNotice?: (notice: CaptchaNotice) => CaptchaNoticeHandle;
  /** How long a call waits for the user to solve a CAPTCHA; absent: until solved, Skip or Stop (chat). */
  captchaWaitMs?: number;
  /** How often the page is looked at while waiting (tests). */
  captchaPollMs?: number;
  /**
   * Who is calling, for state the read tools keep per caller (load_all's collected text, list_images'
   * ids): "mcp:<session>" for each MCP client, "chat:<view>" for each of the side panel's chat views; absent for automation runs.
   */
  clientId?: string;
  /** ask_page's reader model; present = a model connection exists and ask_page is offered. */
  reader?: ReaderSetup;
  /**
   * resend_request: asks before a resend that can change data, like a risky click (auto-allow rules
   * apply), even when risky-click questions are off. Absent: `confirm`; neither: such resends are refused.
   */
  confirmResend?: (what: string, kind: ConfirmKind, host?: string, detail?: ConfirmDetail) => Promise<ConfirmAnswer>;
  /** resend_request: the user's rate (per second, shared by every caller) and cap (per conversation or MCP session); absent: the defaults. */
  resendLimits?: { perSecond?: number; cap?: number };
  /**
   * The chat or MCP session this call belongs to, the same object for as long as it lasts (a new
   * chat or session brings a new one): counts kept per conversation, like resend_request's cap,
   * live under it. Absent: the snapshot memo stands in (automation runs, one per case).
   */
  conversation?: object;
  /** The chat's or MCP client's activity reports: each call shows in the page and the side panel. Absent in automation runs. */
  activity?: ActivityReporter;
  /**
   * The user's rules as they are now (Settings, vault), read right before each action and each step
   * of a batch, so a change made while the run goes on applies at once. Absent: the rules above stand.
   */
  livePolicy?: () => Promise<LivePolicy>;
  /** An MCP client handed this run its task (delegate_task): delegating again is refused. */
  delegated?: boolean;
}

/** The part of the rules the user can change while a run goes on, read again before every action. */
export type LivePolicy = Pick<ToolContext, 'sites' | 'toolGroups' | 'confirm' | 'vaultLocked' | 'rawRequestSites' | 'vault'> & {
  /** The folders the run may use now (a delegated run's parent can take them back); absent: the run's own. */
  folders?: readonly RightedFolder[];
};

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
  /** The question about this action was withdrawn because the user changed the task (not a "no", not a failure): the run goes on. */
  voided?: boolean;
  /** The task reported its result (finish_item): the run ends here as finished. */
  final?: boolean;
  /** The tab did not answer in time or needs the user (frozen, discarded): the action's outcome is unconfirmed and the tab is blocked until a state recheck. */
  timedOut?: boolean;
  /** The user pressed Stop while a tool was waiting for them (e.g. request_user_action). */
  aborted?: boolean;
  /** Replaces describeCall's label once the action ran (a typed secret is masked). */
  label?: string;
  /** The value typed into a password-like field: kept in memory only, to mask it in what is exported. */
  secretValue?: string;
  /** A batch (run_steps, fill_form): the actions performed, in order, recorded for replay like separate calls (also when a later step failed). */
  steps?: Step[];
  /** A batch: every value typed into a password-like field. */
  secretValues?: string[];
}

/** How an evaluate_js result says the user's setting let it run unasked. */
const EVAL_AUTO_ALLOWED = "Auto-allowed without asking the user (the user's setting: always allow running JavaScript).";

/** The most characters of an evaluate_js result shown. */
const EVAL_RESULT_CHARS = 4000;
const QA_TOOL_NAMES = new Set(['check_links', 'check_accessibility', 'get_console']);

function applyActiveSecretMask(out: ToolOutput, ctx: Pick<ToolContext, 'activeSecrets' | 'turnSecrets' | 'seenSecrets' | 'vault'>): ToolOutput {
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
    maskContextOf(ctx),
  );
  return { text };
}

async function getRequest(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  const entries = await requestSource(args.run, ctx.browser.tabId);
  if (!entries) return { text: NO_SAVED_RUN, error: true };
  const id = String(args.id ?? '').replace(/^\[|\]$/g, '');
  const entry = entries.find((e) => e.key === id);
  if (!entry) return { text: `No request with the id "${id}". Use an id in brackets from list_requests.`, error: true };
  // Raw-ness, identity, typed secrets and echoed header values are all decided in src/lib/mask.
  return { text: requestDetailText(entry, { ctx: maskContextOf(ctx), maxBody: Number(args.max_body) || undefined }) };
}

/** Runs a recon read over the tab's requests, or a saved run's. */
async function reconSource(args: Record<string, unknown>, ctx: ToolContext, run: (entries: NetEntry[]) => ToolOutput | Promise<ToolOutput>): Promise<ToolOutput> {
  const entries = await requestSource(args.run, ctx.browser.tabId);
  if (!entries) return { text: NO_SAVED_RUN, error: true };
  const out = await run(entries);
  const mask = typedSecretMask(ctx);
  return mask ? { ...out, text: mask(out.text) } : out;
}

async function savedConsole(run: string, level: 'all' | 'error' | 'warning', query: string, limit: number, ctx: ToolContext): Promise<ToolOutput> {
  const set = await loadSavedRequests(run);
  if (!set) return { text: NO_SAVED_RUN, error: true };
  const q = query.trim().toLowerCase();
  const rows = set.console.filter((e) => (level === 'all' || e.level === level) && (!q || e.text.toLowerCase().includes(q) || (e.url ?? '').toLowerCase().includes(q)));
  if (!rows.length) return { text: 'No matching console entries in that saved run.' };
  const shown = rows.slice(-Math.min(100, Math.max(1, limit)));
  const mask = typedSecretMask(ctx);
  const text = `Console entries (${shown.length} of ${rows.length}):\n${formatConsole(shown, { mask: true })}`;
  return { text: mask ? mask(text) : text };
}

const optionalText = (v: unknown): string | undefined => (v == null ? undefined : String(v));

export async function executeTool(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  // Fail closed: output is never produced before the user's list of hidden values is loaded.
  if (!(await userMasksReady())) return { text: USER_MASKS_UNAVAILABLE, error: true };
  if (masksMissingFor(ctx.tabs ? ctx.tabs.all() : [ctx.browser.tabId]) && !PERSONAL_TOOLS.some(t => t.name === name) &&
      !['list_files', 'read_file', 'present_table', 'web_search', 'finish_item'].includes(name)) {
    return { text: MASKS_UNAVAILABLE, error: true };
  }
  const t0 = Date.now();
  // The whole call runs under the user's rules as they are now (site limit, questions, tool groups, vault).
  const policy = await withLatestPolicy(ctx);
  // A workspace the user locked for saved info runs without the vault, identity and personal access.
  const run = savedInfoLocked(ctx) ? withoutSavedInfo(policy) : policy;
  // Indicators are a courtesy: a page that cannot show them does not stop the call.
  await run.activity?.step(name, run.browser.tabId).catch(() => undefined);
  const inner = await executeToolInner(name, args, run);
  keepTabSwitch(ctx, run);
  // Masked with the run's own context (its vault and every vault value it has seen): a vault locked mid-run still hides its values.
  const out = applyActiveSecretMask(inner, ctx);
  out.ms = Date.now() - t0;
  return out;
}

/** switch_tab, open_tab and close_tab move the run to another tab, as they always did on the run's context. */
function keepTabSwitch(ctx: ToolContext, run: ToolContext): void {
  if (run !== ctx && run.browser !== ctx.browser) ctx.browser = run.browser;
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
  if (SAVED_INFO_TOOLS.has(name) && savedInfoLocked(ctx)) return { text: SAVED_INFO_LOCKED_TEXT, error: true };
  // Enforced here, not only by leaving the tools out: a model may call a tool it was not given.
  if (ctx.readOnly && !READ_ONLY.has(name)) return { text: `"${name}" is not available here: this run may only look at the page, not change it.`, error: true };
  if (QA_TOOL_NAMES.has(name) && !qaToolsEnabled(ctx)) return { text: `${name} is turned off (Settings → Tool groups → QA).`, error: true };
  if (REQUEST_TOOL_NAMES.has(name) && !requestToolsEnabled(ctx)) return { text: `${name} is turned off (Settings → Tool groups → QA, or Developer features → Recon tools).`, error: true };
  if (name === 'evaluate_js' && !devToolsEnabled(ctx)) return { text: 'evaluate_js is turned off (Settings → Tool groups → Dev).', error: true };
  if (RECON_TOOL_NAMES.has(name) && !reconToolsEnabled(ctx)) return { text: `${name} is turned off (Settings → Developer features → Recon tools).`, error: true };
  if (name === 'web_search' && ctx.sites) return { text: 'Web search is off while the site limit is on: it would read pages of other sites.', error: true };
  if (name === 'finish_item') return finishItem(args, ctx);
  if (ctx.delegated && DELEGATE_TOOL_NAMES.has(name)) return { text: REDELEGATION_REFUSED, error: true };
  if (name === 'list_tabs' || name === 'switch_tab' || name === 'open_tab' || name === 'close_tab') return tabTool(name, args, ctx);
  const b = ctx.browser;
  // A tab that is frozen, discarded or left without an answer gets no page call until the user has looked (§5.2, §5.3).
  if (PAGE_TOOLS.has(name)) {
    const needs = await checkBeforeAction(ctx);
    if (needs) return needs;
  }
  try {
    if (PERSONAL_TOOLS.some(tool => tool.name === name)) return await runPersonal(name, args, ctx);
    const read = async (work: (run: ToolContext) => Promise<ToolOutput>) => {
      const r = await runTimed(ctx, stepWord(name), work);
      return 'out' in r ? r.out : r.value;
    };
    if (name === 'get_page') return await read((run) => getPage(run, args.detail));
    if (name === 'get_page_text') return await read(() => pageTextTool(b, args, typedSecretMask(ctx), ctx.sites, ctx.clientId));
    if (name === 'search_text') return await read(() => searchTextTool(b, args, typedSecretMask(ctx), ctx.sites, ctx.clientId));
    if (name === 'get_html') return await read(() => getHtmlTool(b, args, { detail: resolveDetail(undefined, ctx.pageDetail), rawSites: ctx.rawRequestSites ?? [], mask: typedSecretMask(ctx) }));
    if (name === 'list_images') return await read(() => listImagesTool(b, args, typedSecretMask(ctx), ctx.clientId));
    if (name === 'view_images') return await read((run) => viewImagesTool(b, args, { vision: ctx.vision, sites: ctx.sites, mask: typedSecretMask(ctx), signal: run.signal, client: ctx.clientId }));
    if (name === 'ask_page') return await askPageTool(args, ctx);
    if (name === 'find') {
      const query = String(args.query ?? '').trim();
      if (!query) return { text: 'find needs a non-empty query.', error: true };
      const max = Math.min(50, Math.max(1, Number(args.max) || 20));
      const result = await runTimed(ctx, stepWord(name), () => b.find(query, max));
      if ('out' in result) return result.out;
      const found = result.value;
      // The query is not echoed: a part of a hidden value typed as a query would come back verbatim.
      if (!found.length) return { text: 'No visible elements matched the query.' };
      const lines = found.map((e) => `[${e.ref}] ${e.role}${e.name ? ` "${e.name}"` : ''}${e.hint ? ` {${e.hint}}` : ''}${e.inView ? '' : ' (off-screen)'}${e.concealed ? ' (hidden from people)' : ''}`);
      return { text: `Found ${found.length} element${found.length === 1 ? '' : 's'} matching the query:\n${lines.join('\n')}` };
    }
    if (name === 'get_console') {
      const rawLevel = String(args.level ?? 'all').toLowerCase();
      const level = rawLevel === 'error' || rawLevel === 'warning' ? rawLevel : 'all';
      const query = String(args.query ?? '');
      const limit = Number(args.limit) || 30;
      if (args.run) return savedConsole(String(args.run), level, query, limit, ctx);
      const pageUrl = (await Promise.resolve().then(() => b.tab()).catch(() => undefined))?.url;
      return { text: consoleLog.formatQuery(b.tabId, { level, query, limit, pageUrl }, maskContextOf(ctx)) };
    }
    if (name === 'list_requests') return await listRequests(args, ctx);
    if (name === 'get_request') return await getRequest(args, ctx);
    if (name === 'evaluate_js') return await evaluateJs(args, ctx);
    if (name === 'resend_request') return await resendRequestTool(args, ctx);
    if (name === 'endpoint_map') return await reconSource(args, ctx, (entries) => endpointMapTool(args, entries));
    if (name === 'check_security_headers') return await reconSource({}, ctx, async (entries) => securityHeadersTool(args, entries, (await b.tab().catch(() => undefined))?.url ?? '', maskContextOf(ctx)));
    if (RECON_DEEP_TOOLS.has(name)) return await reconDeepTool(name, args, ctx);
    if (name === 'screenshot') return await read((run) => screenshotTool(b, args, collectMaskSecrets(ctx, 'screenshot'), ctx.clientId, run.signal));
    if (name === 'view_hidden') return await read(() => viewHiddenTool(b, args, { secrets: collectMaskSecrets(ctx, 'screenshot'), mask: typedSecretMask(ctx), clientId: ctx.clientId }));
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
      const result = await runTimed(ctx, stepWord(name), () => b.accessibilityAudit());
      if ('out' in result) return result.out;
      const r = result.value;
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
      return { text: inspectRequestText(networkLog.entries, b.tabId, String(args.query ?? ''), maskContextOf(ctx)) };
    }
    if (name === 'list_files') {
      const path = String(args.path ?? '');
      if (isCapturesPath(path)) {
        const entries = listCaptureEntries(ctx.clientId);
        if (!entries.length) return { text: 'No files.' };
        return { text: entries.map((e) => `${e.path} (${formatSize(e.size)})`).join('\n') };
      }
      const entries = await listFilesWithRights(ctx.folderRights, path);
      if (!path.trim() && hasCaptures(ctx.clientId)) {
        entries.push({ path: CAPTURES_DIR, kind: 'dir' }, ...listCaptureEntries(ctx.clientId));
      }
      if (!entries.length) return { text: 'No files.' };
      return { text: entries.map((e) => (e.kind === 'dir' ? `${e.path}/` : `${e.path} (${formatSize(e.size)})`)).join('\n') };
    }
    if (name === 'download_file') return await read((run) => writeProjectFile(args, run, true));
    if (name === 'write_file') return await writeProjectFile(args, ctx);
    if (name === 'read_file') {
      const path = String(args.path ?? '');
      const file = isCapturesPath(path) ? getCaptureFile(ctx.clientId, path) : await getFileWithRights(ctx.folderRights, path);
      if (isImageFile(file.name)) {
        if (!ctx.vision) return { text: `${path} is an image; this model has no vision enabled.`, error: true };
        // By its size, before it is read: the whole file would be held as text.
        if (file.size > MAX_IMAGE_BYTES) return { text: `${path} is too large to attach as an image (${formatSize(file.size)}; the limit is ${formatSize(MAX_IMAGE_BYTES)}).`, error: true };
        return { text: `Image ${path} attached.`, images: [await fileToDataUrl(file)] };
      }
      if (!(await isProbablyText(file))) return { text: `${path} is a binary file (${formatSize(file.size)}); cannot read it as text.`, error: true };
      const r = await readTextFile(file, Number(args.offset) || 0);
      return {
        text: `File ${path}${isCapturesPath(path) ? '' : await readRevision(ctx, path, file)} (${r.total != null ? `${r.total} chars` : formatSize(file.size)}${r.more ? `, showing from ${Number(args.offset) || 0}; call again with offset=${r.nextOffset} for more` : ''}):\n${r.text}`,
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
      if (ctx.memo) forgetSnapshot(ctx.memo);
      const note = res.note?.trim();
      const prefix = `User resumed after manual action (${reason}).${note ? `\nUser note: ${note}` : ''}`;
      try {
        // The user may have changed the rules (or locked the vault) while the run waited.
        const needs = await checkBeforeAction(ctx);
        if (needs) return needs;
        return await read(async (run) => withPage(await withLatestPolicy(run), prefix, false));
      } catch (e) {
        return { text: `${prefix}\n\n(Could not read page snapshot: ${(e as Error).message})` };
      }
    }
    if (name === 'run_steps') return await runStepsTool(args, ctx, pageAfterAction);
    if (name === 'fill_form') return await fillFormTool(args, ctx, pageAfterAction);
    if (!ACTIONS.has(name)) return { text: `Unknown tool "${name}".`, error: true };
    return await singleAction(name, args, ctx);
  } catch (e) {
    return { text: `Error: ${(e as Error).message}`, error: true, fatal: e instanceof FatalPageError };
  }
}

/** The tools that go to the tab's page: checked against the tab's state before they run. */
const PAGE_TOOLS = new Set([...ACTIONS, 'run_steps', 'fill_form', 'get_page', 'get_page_text', 'screenshot', 'find', 'ask_page', 'search_text', 'get_html', 'list_images', 'view_images', 'view_hidden', 'check_accessibility', 'download_file']);

/** One action as its own call: the action, then the page (only what changed when possible). */
async function singleAction(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  if (OWN_LIMIT.has(name)) return singleUntimed(name, args, ctx);
  // 30 s from the action's start until its page is read (workspaces §5.3); waits for the user stop the clock.
  const timedRun = await runTimed(ctx, stepWord(name), (run, clock) => singleUntimed(name, args, run, clock));
  return 'out' in timedRun ? timedRun.out : timedRun.value;
}

async function singleUntimed(name: string, args: Record<string, unknown>, ctx: ToolContext, clock?: ActionClock): Promise<ToolOutput> {
  const r = await performUntimed(name, args, ctx);
  if (r.status === 'refused') return { text: r.msg, error: true };
  if (r.status === 'failed') return { text: `Error: ${r.msg}`, error: true, fatal: r.fatal };
  if (r.status === 'declined') return { text: r.msg, error: true, declined: true };
  if (r.status === 'stopped') return { text: r.msg, error: true, fatal: true, step: r.step };
  if (r.status === 'aborted') return { text: r.msg, error: true, aborted: true, ...(r.step ? { step: r.step } : {}) };
  const extras = extrasText(r.extras);
  const afterSingle = async (ctx: ToolContext, clock: ActionClock): Promise<ToolOutput> => {
    const captcha = await checkCaptcha(ctx, clock);
    ctx.signal?.throwIfAborted();
    // Read again: the site limit may have changed during the action or the CAPTCHA wait.
    const out = await pageAfterAction(await withLatestPolicy(ctx), [r.msg, extras, captcha].filter(Boolean).join('\n'), true);
    if (out.fatal) return { ...out, step: r.step };
    return {
      ...out,
      step: r.step,
      ...(r.secretValue ? { label: name === 'type' ? describeCall(name, { ...args, text: MASK }) : describeCall(name, args), secretValue: r.secretValue } : {}),
    };
  };
  if (!clock) {
    // wait/load_all have their own action budget. Their follow-up reads still need a deadline.
    const read = await runTimed(ctx, stepWord('get_page'), (run, deadline) => afterSingle(run, deadline));
    return 'out' in read ? read.out : read.value;
  }
  return afterSingle(ctx, clock);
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
    const refused = await siteLimitRefusal('evaluate_js', args, b, ctx.sites, maskContextOf(ctx));
    if (refused) return { text: refused, error: true };
  }
  const ask = ctx.confirmEval ?? (ctx.confirm ? async (expr: string) => answerOf(await ctx.confirm!(expr, 'eval')).ok : undefined);
  if (!ask) return { text: 'evaluate_js requires interactive user confirmation and cannot run unattended.', error: true };
  const allowed = !!ctx.evalAlwaysAllowed;
  if (!allowed && !(await ask(expression))) {
    // An approval card answers Stop with no: that is the user's stop, not a decline.
    if (ctx.signal?.aborted) return { text: stoppedWhileAsking('running this JavaScript expression'), error: true, aborted: true };
    return { text: 'The user declined running this JavaScript expression. The run was stopped; nothing was run.', error: true, declined: true };
  }
  let out: ToolOutput;
  try {
    await debuggerManager.attach(b.tabId);
    // What the script gives back is the page's text: masked under the policy of the page it ran in, before it is cut.
    const policy = policyFor((await b.tab().catch(() => undefined))?.url, maskContextOf(ctx));
    const finish = consoleLog.startScript(b.tabId, 'AI', shown('text', expression, policy));
    try {
      const result = await b.evaluateJs(expression, EVAL_RESULT_CHARS, (s) => shown('text', s, policy));
      finish(result);
      out = { text: allowed ? `${EVAL_AUTO_ALLOWED}\nResult:\n${result}` : `Result:\n${result}` };
    } catch (error) {
      finish(shown('text', error instanceof Error ? error.message : String(error), policy), true);
      throw error;
    }
  } catch (e) {
    out = { text: `Error: ${(e as Error).message}`, error: true, fatal: e instanceof FatalPageError };
  }
  return (await siteLimitStop(b, ctx)) ?? out;
}

/** list_tabs / switch_tab / open_tab. Only tabs of the chat's scope can be reached: the check is here, not in the prompt. */
async function tabTool(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  const scope = ctx.tabs;
  if (!scope) return { text: 'Only the current tab is available here.', error: true };
  try {
    if (name === 'list_tabs') {
      const tabs = await scope.list();
      return { text: `Your tabs (the only ones you can use):\n${TabScope.describe(tabs, maskContextOf(ctx))}` };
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
    await ctx.activity?.step(name, ctx.browser.tabId).catch(() => undefined);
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

/**
 * The page after an action. A script can still take the page off the allowed sites after the
 * action's own check (a delayed redirect, or while a CAPTCHA was waited for): the page is looked at
 * once more after it was read, and when it left the sites nothing of what was read is returned.
 */
async function pageAfterAction(ctx: ToolContext, prefix: string, allowDelta: boolean, acted = true): Promise<ToolOutput> {
  const out = await withPage(ctx, prefix, allowDelta);
  // Nothing ran (every step refused on a page outside the limit): that page may still be looked at.
  if (!acted) return out;
  return (await siteLimitStop(ctx.browser, ctx)) ?? out;
}

/** get_page: the snapshot at its `detail` (else the setting); an unknown level is named, and the setting used. */
function getPage(ctx: ToolContext, detailArg: unknown): Promise<ToolOutput> {
  const detail = resolveDetail(detailArg, ctx.pageDetail);
  const wrong = detailArg != null && detailArg !== '' && !parsePageDetail(detailArg);
  const note = wrong ? `(detail must be compact, standard or full; "${String(detailArg).slice(0, 20)}" is not one, so this is ${detail}.)` : '';
  return withPage(ctx, note, false, detail);
}

async function withPage(ctx: ToolContext, prefix: string, allowDelta: boolean, detail: PageDetail = resolveDetail(undefined, ctx.pageDetail)): Promise<ToolOutput> {
  let snap: string;
  let captcha = false;
  let pageUrl = '';
  if (typeof ctx.browser.snapshot === 'function') {
    const raw = await ctx.browser.snapshot({ ...snapshotOptions(detail), rawSites: ctx.rawRequestSites, mask: typedSecretMask(ctx) });
    snap = formatSnapshot(raw);
    captcha = !!raw.captcha;
    pageUrl = raw.url ?? '';
  } else {
    snap = await ctx.browser.snapshotText(detail, ctx.rawRequestSites, typedSecretMask(ctx));
    pageUrl = /^URL:\s*(.+)$/m.exec(snap)?.[1]?.trim() ?? '';
  }
  const maskList = collectMaskSecrets(ctx);
  const shot = ctx.vision ? await pageShot(ctx.browser, collectMaskSecrets(ctx, 'screenshot')) : {};
  const images = ctx.vision ? [shot.image ?? ''].filter(Boolean) : undefined;
  if (ctx.signal?.aborted) return { text: 'Page read cancelled.', aborted: true };
  const memo = ctx.memo;
  // Store raw unmasked snapshot in memo so future diff baselines stay accurate; mask only what goes to the model.
  const delta = allowDelta && canDiff(memo, ctx.browser.tabId, detail) ? diffSnapshot(memo.text, snap) : null;
  if (!delta && memo) rememberSnapshot(memo, ctx.browser.tabId, snap, detail);
  const shown = maskList.length ? maskSecrets(delta ?? snap, maskList) : (delta ?? snap);
  const vaultHint = [vaultHintsForUrl(ctx.vault, pageUrl), identityHintForUrl(ctx.identity, pageUrl)].filter(Boolean).join('\n');
  // After an action checkCaptcha has already said so (and waited); a plain read gets the rule.
  const captchaHint =
    !captcha || /A CAPTCHA \(/.test(prefix)
      ? ''
      : `\n\nNote: a CAPTCHA widget is visible on this page. Only the user can solve it: do not try to solve it or get around it. ${ctx.requestUserAction ? 'Call request_user_action with reason "captcha" so the user can solve it.' : 'Tell the user it needs them.'}`;
  return {
    text: (prefix ? prefix + '\n\n' : '') + (vaultHint ? vaultHint + '\n\n' : '') + shown + captchaHint + (shot.note ? `\n\n${shot.note}` : ''),
    images,
  };
}
