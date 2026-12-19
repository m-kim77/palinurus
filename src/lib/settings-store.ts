// Settings types and storage, without React, so the service worker and the
// translation content script can use them too. The React hook lives in settings.ts.
import type { ActivityOptions, MotionSpeed } from './activity/activity';
import { getLang, type Lang, type LangSetting } from './i18n';
import { SAVE_REQUESTS_MODES, type SaveRequestsMode } from './netruns/store';
import { EFFORTS, THINKING, type ProviderConfig } from './providers/types';
import { thinkingOf } from './providers/thinking';
import type { EngineSetting, RegionSetting, WebOptions } from './web/search';
import { makeSitePolicy, type SitePolicy } from './agent/sites';
import type { ToolGroupFlags } from './agent/tool-defs';
import { DEFAULT_PORT, MIN_TOKEN_LENGTH, randomHex } from '../../mcp-bridge/src/protocol';
import { PAGE_DETAILS, type PageDetail } from './read/detail';
import { clampCap, clampPerSecond } from './recon/limiter';
import { isPublicSuffixEntry } from './browser/public-suffix';
import { normalizeAccounts, normalizeStartWith, type Account, type StartWith } from './accounts';

export interface WebSettings {
  /** Give the chat's AI the web_search tool (default on). */
  enabled?: boolean;
  /** 'auto' = SearXNG / Brave API (when configured), then Google (background tab). */
  engine?: EngineSetting;
  /** 'auto' = from the query's script (Hangul → Korea). */
  region?: RegionSetting;
  /** A SearXNG instance, e.g. http://localhost:8080. */
  searxngUrl?: string;
  /** Brave Search API subscription token. */
  braveKey?: string;
  /** Results per search (default 5). */
  results?: number;
  /** Sites never shown or read: one domain per line. */
  blocked?: string;
  /** Search Google in a background tab when the other engines fail (default on). */
  useTabs?: boolean;
  /** Google's address, e.g. https://www.google.co.kr (tests point it at a local page). */
  googleUrl?: string;
  /** Local or intranet hosts web_search may read anyway, one per line (an internal wiki). */
  allowHosts?: string;
}

export interface SiteLimitSettings {
  /** Apply the lists below (default off; the lists are kept while it is off). */
  enabled?: boolean;
  /** Sites the AI may open, one per line ("example.com", "*.example.com", "host:8443"); empty = all but the excluded ones. */
  allow?: string;
  /** Sites the AI may never open, even when they match `allow`. */
  block?: string;
}

/** The MCP bridge (mcp-bridge/): Claude Code, Codex and other MCP clients use the chat's tools through the side panel. */
export interface BridgeSettings {
  /** Connect to the bridge on 127.0.0.1 while the panel is open (default off). */
  enabled?: boolean;
  /** The bridge's port (PALINURUS_PORT); default DEFAULT_PORT. */
  port?: number;
  /** The pairing token (PALINURUS_TOKEN), made when the connection is first turned on. */
  token?: string;
}

export type TerminalViewMode = 'background' | 'view';
export type TerminalCloseTabsPolicy = 'ask' | 'cleanup' | 'keep';

/** Side panel terminal (beta): runs a local CLI agent via the native helper. */
export interface TerminalSettings {
  /** Developer workspaces explicitly granted personal tools. */
  personalWorkspaces?: string[];
  /** Show the Terminal tab and keep nativeMessaging connected (default off). */
  enabled?: boolean;
  /** Default agent preset id when opening a new terminal session. */
  defaultAgent?: string;
  /** How agent tabs are displayed: 'background' (collapsed tab group, default) or 'view'. */
  viewMode?: TerminalViewMode;
  /** Last selected workspace id in the Terminal tab. */
  allowInternet?: boolean;
  lastWorkspaceId?: string;
  /** What to do with agent-opened tabs when stopping a terminal session (default 'ask'). */
  closeTabsOnStop?: TerminalCloseTabsPolicy;
}

export function terminalViewMode(s: Settings): TerminalViewMode {
  return s.terminal?.viewMode ?? 'background';
}

export function terminalCloseTabsPolicy(s: Settings): TerminalCloseTabsPolicy {
  return s.terminal?.closeTabsOnStop ?? 'ask';
}

/** A new pairing token: 32 random bytes in hex. */
export function newBridgeToken(): string {
  return randomHex(32);
}

export function bridgePort(s: Settings): number {
  return s.bridge?.port ?? DEFAULT_PORT;
}

export type TranslateMode = 'dual' | 'replace';
export type TranslateStyle = 'plain' | 'dim' | 'underline' | 'highlight';
export type TranslateEngine = 'auto' | 'llm' | 'chrome';
/** How the model writes image text boxes: auto-detect, 0–1000 of the image size, or pixels of the sent image. */
export type BoxFormat = 'auto' | 'norm1000' | 'pixel';

export interface SiteRule {
  /** Translate the page text whenever a page of this site loads. */
  text?: boolean;
  /** Translate the text in images (comics, screenshots) whenever a page of this site loads. */
  images?: boolean;
  /** Per-site engine override (e.g. 'llm' to always use the connected model on this site). */
  engine?: TranslateEngine;
}

export interface TranslateSettings {
  /** Target language code (see languages.ts); unset = the UI language. */
  target?: string;
  /** dual = original with the translation under it, replace = translation only. */
  mode?: TranslateMode;
  style?: TranslateStyle;
  /** 'auto' (default) = Chrome built-in first, LLM for unsupported/mixed/images; 'llm' = connected model; 'chrome' = Chrome built-in. */
  engine?: TranslateEngine;
  /** Model connection for page text; unset = the chat's model. */
  textProviderId?: string;
  /** Model connection for images; unset = the first vision connection, else the chat's model. */
  imageProviderId?: string;
  /** Lines like "Luffy = 루피" that the model must follow. */
  glossary?: string;
  /** Hostname → what to translate automatically on that site. */
  sites?: Record<string, SiteRule>;
  /** Images smaller than this (CSS px, either side) are skipped. */
  imageMinSize?: number;
  /** Longest side of each image piece sent to the model, in pixels. */
  imageMaxSide?: number;
  boxFormat?: BoxFormat;
}

export interface Settings {
  providers: ProviderConfig[];
  activeProviderId?: string;
  /** Actions the AI may take for one request; none: no limit (a run going in circles still stops). */
  stepLimit?: number;
  /** Attach the current page snapshot to every user message. */
  autoAttachPage: boolean;
  /** One-click prompts shown above the chat composer. */
  quickPrompts: string[];
  /** UI language; 'auto' follows the browser. */
  language?: LangSetting;
  /** Chat: ask before the AI clicks pay/buy/delete/send controls (default on). Automation runs are unattended and never ask. */
  confirmRisky?: boolean;
  /** A pay or buy button is asked about every time, also after "allow this session" (default on). */
  alwaysAskPay?: boolean;
  /** evaluate_js runs without asking in Chat and MCP (default off: every expression is shown and asked about). Unattended runs still never run it. */
  alwaysAllowEval?: boolean;
  /** Chat: plan long requests and do them step by step, each step in a fresh conversation (default on). */
  splitTasks?: boolean;
  /** Chat: show the AI's tabs as a "🤖 Pilot" tab group; dragging a tab in or out adds or removes it (default on). */
  groupTabs?: boolean;
  /** Chat and MCP: a border and a chip in the tab the AI works in (default on). */
  activityBorder?: boolean;
  /** Chat and MCP: the AI's cursor glides to what it clicks (default on). */
  aiCursor?: boolean;
  /** Chat and MCP: scroll in small steps instead of one jump (default on). */
  smoothScroll?: boolean;
  /** How fast the AI's cursor and scrolling move (default normal). */
  motionSpeed?: MotionSpeed;
  /** Chat: stream model output as it arrives (default on). */
  stream?: boolean;
  /** Chat: show the model's reasoning/thinking block when present (default on). */
  showReasoning?: boolean;
  /** Chat: show token counts, tok/s and time to first token in the run summary (default on). */
  showSpeed?: boolean;
  translate?: TranslateSettings;
  web?: WebSettings;
  /** Keep the AI on listed sites: navigate, open_tab and link clicks elsewhere are refused, and a run stops if a page leaves them. */
  siteLimit?: SiteLimitSettings;
  /** Optional tool groups: qa (check_links, check_accessibility, get_console; off by default in chat) and dev (evaluate_js; off by default). */
  toolGroups?: ToolGroupFlags;
  /** Legacy flag migrated to toolGroups.qa. */
  linkCheck?: boolean;
  bridge?: BridgeSettings;
  terminal?: TerminalSettings;
  /** Show the Developer tools tab (network, console). Off on a new install; on for settings saved before the switch existed. */
  showDevtools?: boolean;
  /** Developer tools: show requests under the AI action that caused them (default on). */
  groupNetworkByAction?: boolean;
  /** Automation: which cases keep their requests and console messages (default: only those that did not pass). */
  saveRequests?: SaveRequestsMode;
  /** Sites (one per line) whose requests the AI and MCP clients see unmasked through get_request and list_requests. Empty: always masked. */
  rawRequestSites?: string;
  /** How much a page snapshot shows the AI and MCP clients: compact, standard (default) or full. */
  pageDetail?: PageDetail;
  /** The model ask_page's reader uses: 'same' (default: the chat's connection) or the id of another saved connection. */
  readerModel?: string;
  /** resend_request: sends per second, shared by the chat and every MCP client (default 2, 1–10). */
  resendPerSecond?: number;
  /** resend_request: sends per conversation or MCP session (default 200, 1–1000). */
  resendCap?: number;
  /** delegate_task: the ids of the saved model connections MCP clients may hand work to (default none). */
  delegateModels?: string[];
  /** Ask the model once, with no tools, why a run got stuck (the report button's diagnosis; costs one call). Default on; only `false` turns it off. */
  diagnoseStuck?: boolean;
  /** CLI accounts: a CLI with its own login folder (see accounts.ts). */
  accounts?: Account[];
  /** What a new empty panel starts with: a saved connection or an account. Unset: the person chooses. */
  startWith?: StartWith;
  /** The session screen (several conversation tabs in Chat). Hidden while it is built: off unless set by hand. */
  sessionScreen?: boolean;
  /** With the session screen: a Chrome notification when a session waits for the user. On unless set to false. */
  notifyWaits?: boolean;
}

const lines = (v: string | undefined) =>
  (v ?? '')
    .split(/[\n,]/)
    .map((l) => l.trim())
    .filter(Boolean);

/** The sites the user opened up for unmasked request details; an entry that is a public suffix ("co.uk", "github.io") is refused. */
export function rawRequestSites(s: Settings): string[] {
  return lines(s.rawRequestSites).filter((l) => !isPublicSuffixEntry(l));
}

/** Entries of the unmasked-sites list refused because each names a public suffix, for the settings to show. */
export function publicSuffixRawSites(s: Settings): string[] {
  return lines(s.rawRequestSites).filter(isPublicSuffixEntry);
}

export function webEnabled(s: Settings): boolean {
  return s.web?.enabled !== false;
}

/** The site limit in force, or undefined when it is off or lists nothing. */
export function sitePolicy(s: Settings): SitePolicy | undefined {
  return s.siteLimit?.enabled ? makeSitePolicy(s.siteLimit.allow, s.siteLimit.block) : undefined;
}

/**
 * What the web_search tool runs with, or undefined when it is turned off.
 * A site limit turns it off too: web search reads pages of any site.
 */
export function webToolOptions(s: Settings): WebOptions | undefined {
  if (!webEnabled(s) || sitePolicy(s)) return undefined;
  const w = s.web ?? {};
  return {
    engine: w.engine ?? 'auto',
    region: w.region ?? 'auto',
    searxngUrl: w.searxngUrl?.trim() || undefined,
    braveKey: w.braveKey?.trim() || undefined,
    results: w.results,
    useTabs: w.useTabs !== false,
    googleUrl: w.googleUrl?.trim() || undefined,
    blocked: lines(w.blocked),
    allowHosts: lines(w.allowHosts),
  };
}

export const QUICK_PROMPTS: Record<Lang, string[]> = {
  ko: [
    '이 페이지를 3줄로 요약해줘',
    '이 페이지의 주요 항목(이름, 가격/날짜, 링크 등)을 표로 정리해줘',
    '이 페이지의 링크를 모두 점검해서 깨진 링크가 있는지 알려줘',
    '이 페이지의 접근성 문제를 점검해줘',
    '이 페이지의 버튼을 하나씩 눌러보고 오류(오류 메시지, JavaScript 오류, 4xx/5xx 응답)가 있는지 확인해줘. 되돌릴 수 없는 동작은 하지 마.',
    '이 폼을 채워줘: ',
  ],
  en: [
    'Summarize this page in 3 lines',
    'Put the main items on this page (name, price/date, link, …) in a table',
    'Check every link on this page and tell me which ones are broken',
    'Check this page for accessibility problems',
    'Click each button on this page one by one and report any errors (error messages, JavaScript errors, 4xx/5xx responses). Skip anything that cannot be undone.',
    'Fill in this form: ',
  ],
};
export const DEFAULT_QUICK_PROMPTS = QUICK_PROMPTS.ko;

/** True when the list is one of the built-in defaults (so it may follow the UI language). */
export function isDefaultQuickPrompts(list: string[]) {
  return Object.values(QUICK_PROMPTS).some((d) => d.join('\n') === list.join('\n'));
}

/** The user's own quick prompts, or the defaults for the current UI language. */
export function effectiveQuickPrompts(s: Settings): string[] {
  return isDefaultQuickPrompts(s.quickPrompts) ? QUICK_PROMPTS[getLang()] : s.quickPrompts;
}

export const DEFAULT_SETTINGS: Settings = {
  providers: [],
  autoAttachPage: true,
  quickPrompts: DEFAULT_QUICK_PROMPTS,
  language: 'auto',
  confirmRisky: true,
  showDevtools: false,
  delegateModels: [],
  accounts: [],
  // G1: the session screen is the default; it can be switched off in Settings → Chat.
  sessionScreen: true,
};

export const SETTINGS_KEY = 'settings';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
const bool = (v: unknown) => (typeof v === 'boolean' ? v : undefined);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const oneOf = <T extends string>(v: unknown, list: readonly T[]) => (list.includes(v as T) ? (v as T) : undefined);
/** Drops the keys whose value is undefined, so defaults fill them in. */
const compact = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

function normalizeProvider(v: unknown): ProviderConfig | undefined {
  if (!isObj(v)) return undefined;
  const id = str(v.id);
  const kind = oneOf(v.kind, ['ollama', 'openai', 'anthropic'] as const);
  if (!id || !kind) return undefined;
  return compact({
    id,
    name: str(v.name) ?? id,
    kind,
    baseUrl: str(v.baseUrl) ?? '',
    apiKey: str(v.apiKey),
    model: str(v.model) ?? '',
    vision: bool(v.vision),
    numCtx: num(v.numCtx),
    // Older settings kept an on/off `think` and, briefly, a separate `effort`.
    thinking: oneOf(v.thinking, THINKING) ?? oneOf(v.effort, EFFORTS) ?? thinkingOf({ think: bool(v.think) }),
    temperature: num(v.temperature),
    followLoaded: bool(v.followLoaded),
  });
}

function normalizeTranslate(v: unknown): TranslateSettings | undefined {
  if (!isObj(v)) return undefined;
  const sites: Record<string, SiteRule> = {};
  if (isObj(v.sites)) {
    for (const [host, rule] of Object.entries(v.sites)) {
      if (isObj(rule)) {
        sites[host] = compact({
          text: bool(rule.text),
          images: bool(rule.images),
          engine: oneOf(rule.engine, ['auto', 'llm', 'chrome'] as const),
        });
      }
    }
  }
  return compact({
    target: str(v.target),
    mode: oneOf(v.mode, ['dual', 'replace'] as const),
    style: oneOf(v.style, ['plain', 'dim', 'underline', 'highlight'] as const),
    engine: oneOf(v.engine, ['auto', 'llm', 'chrome'] as const),
    textProviderId: str(v.textProviderId),
    imageProviderId: str(v.imageProviderId),
    glossary: str(v.glossary),
    sites: isObj(v.sites) ? sites : undefined,
    imageMinSize: num(v.imageMinSize),
    imageMaxSide: num(v.imageMaxSide),
    boxFormat: oneOf(v.boxFormat, ['auto', 'norm1000', 'pixel'] as const),
  });
}

function normalizeSiteLimit(v: unknown): SiteLimitSettings | undefined {
  if (!isObj(v)) return undefined;
  return compact({ enabled: bool(v.enabled), allow: str(v.allow), block: str(v.block) });
}

function normalizeToolGroups(v: unknown, legacyLinkCheck?: boolean): ToolGroupFlags | undefined {
  if (isObj(v)) {
    const out = compact({ qa: bool(v.qa), dev: bool(v.dev), recon: bool(v.recon) });
    return Object.keys(out).length ? out : undefined;
  }
  // Migrate legacy linkCheck setting into toolGroups.qa when toolGroups has not been saved yet.
  if (legacyLinkCheck !== undefined) return { qa: legacyLinkCheck };
  return undefined;
}

function normalizeBridge(v: unknown): BridgeSettings | undefined {
  if (!isObj(v)) return undefined;
  const port = num(v.port);
  const token = str(v.token);
  return compact({
    enabled: bool(v.enabled),
    port: port != null && Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : undefined,
    token: token && token.length >= MIN_TOKEN_LENGTH ? token : undefined,
  });
}

function normalizeTerminal(v: unknown): TerminalSettings | undefined {
  if (!isObj(v)) return undefined;
  const defaultAgent = str(v.defaultAgent)?.trim();
  const lastWorkspaceId = str(v.lastWorkspaceId)?.trim();
  return compact({
    enabled: bool(v.enabled),
    personalWorkspaces: Array.isArray(v.personalWorkspaces) ? v.personalWorkspaces.filter((id): id is string => typeof id === 'string') : undefined,
    defaultAgent: defaultAgent || undefined,
    viewMode: oneOf(v.viewMode, ['background', 'view'] as const),
    allowInternet: bool(v.allowInternet),
    lastWorkspaceId: lastWorkspaceId || undefined,
    closeTabsOnStop: oneOf(v.closeTabsOnStop, ['ask', 'cleanup', 'keep'] as const),
  });
}

function normalizeWeb(v: unknown): WebSettings | undefined {
  if (!isObj(v)) return undefined;
  const rawEngine = v.engine;
  // Migrate removed HTML-scraper engines cleanly to 'auto'.
  const engine =
    oneOf(rawEngine, ['auto', 'google', 'searxng', 'brave'] as const) ??
    (rawEngine === 'duckduckgo' || rawEngine === 'bing' || rawEngine === 'wikipedia' ? 'auto' : undefined);
  return compact({
    enabled: bool(v.enabled),
    engine,
    region: oneOf(v.region, ['auto', 'kr', 'us', 'jp', 'global'] as const),
    searxngUrl: str(v.searxngUrl),
    braveKey: str(v.braveKey),
    results: num(v.results),
    blocked: str(v.blocked),
    useTabs: bool(v.useTabs),
    googleUrl: str(v.googleUrl),
    allowHosts: str(v.allowHosts),
  });
}

/**
 * Settings from storage or a backup file, field by field: a value of the wrong type is dropped
 * (the default is used) instead of breaking the panel on every open.
 */
export function normalizeSettings(raw: unknown): Settings {
  const fields = validSettingsFields(raw);
  return {
    ...DEFAULT_SETTINGS,
    // Settings saved before the Developer tools switch existed: the Network tab was always there, so it stays.
    ...(isObj(raw) ? { showDevtools: true } : {}),
    ...fields,
  };
}

/** Only the fields of `raw` that have the right type (providers always, possibly empty). */
export function validSettingsFields(raw: unknown): Partial<Settings> & { providers: ProviderConfig[] } {
  const v = isObj(raw) ? raw : {};
  const providers = Array.isArray(v.providers) ? v.providers.map(normalizeProvider).filter((p): p is ProviderConfig => !!p) : [];
  const ids = new Set<string>();
  const unique = providers.filter((p) => !ids.has(p.id) && !!ids.add(p.id));
  // The old `maxSteps` (a 25-step cap by default) is not read: runs now go on until done unless the user sets a limit.
  const stepLimit = num(v.stepLimit);
  return compact({
    providers: unique,
    activeProviderId: str(v.activeProviderId),
    stepLimit: stepLimit != null && stepLimit >= 1 ? Math.round(stepLimit) : undefined,
    autoAttachPage: bool(v.autoAttachPage),
    quickPrompts: Array.isArray(v.quickPrompts) ? v.quickPrompts.filter((p): p is string => typeof p === 'string') : undefined,
    language: oneOf(v.language, ['auto', 'ko', 'en'] as const),
    confirmRisky: bool(v.confirmRisky),
    alwaysAskPay: bool(v.alwaysAskPay),
    alwaysAllowEval: bool(v.alwaysAllowEval),
    splitTasks: bool(v.splitTasks),
    groupTabs: bool(v.groupTabs),
    activityBorder: bool(v.activityBorder),
    aiCursor: bool(v.aiCursor),
    smoothScroll: bool(v.smoothScroll),
    motionSpeed: oneOf(v.motionSpeed, ['normal', 'fast'] as const),
    stream: bool(v.stream),
    showReasoning: bool(v.showReasoning),
    showSpeed: bool(v.showSpeed),
    translate: normalizeTranslate(v.translate),
    web: normalizeWeb(v.web),
    siteLimit: normalizeSiteLimit(v.siteLimit),
    toolGroups: normalizeToolGroups(v.toolGroups, bool(v.linkCheck)),
    bridge: normalizeBridge(v.bridge),
    terminal: normalizeTerminal(v.terminal),
    showDevtools: bool(v.showDevtools),
    groupNetworkByAction: bool(v.groupNetworkByAction),
    saveRequests: oneOf(v.saveRequests, SAVE_REQUESTS_MODES),
    rawRequestSites: str(v.rawRequestSites),
    resendPerSecond: num(v.resendPerSecond) === undefined ? undefined : clampPerSecond(v.resendPerSecond),
    resendCap: num(v.resendCap) === undefined ? undefined : clampCap(v.resendCap),
    pageDetail: oneOf(v.pageDetail, PAGE_DETAILS),
    readerModel: str(v.readerModel),
    delegateModels: normalizeIdList(v.delegateModels),
    diagnoseStuck: bool(v.diagnoseStuck),
    accounts: normalizeAccounts(v.accounts),
    startWith: normalizeStartWith(v.startWith),
    sessionScreen: bool(v.sessionScreen),
    notifyWaits: bool(v.notifyWaits),
  });
}

/** A list of connection ids: strings only, trimmed, each once; undefined when it is not a list. */
function normalizeIdList(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const ids = v.filter((id): id is string => typeof id === 'string').map((id) => id.trim()).filter(Boolean);
  return [...new Set(ids)];
}

export async function loadSettings(): Promise<Settings> {
  const r = await chrome.storage.local.get(SETTINGS_KEY);
  return normalizeSettings(r[SETTINGS_KEY]);
}

export async function saveSettings(s: Settings) {
  await chrome.storage.local.set({ [SETTINGS_KEY]: s });
}

/** The activity indicators and the AI's motion as the user set them. */
export function activityOptionsOf(s: Settings): ActivityOptions {
  return { border: s.activityBorder !== false, cursor: s.aiCursor !== false, smoothScroll: s.smoothScroll !== false, speed: s.motionSpeed ?? 'normal' };
}

export function activeProvider(s: Settings): ProviderConfig | undefined {
  return s.providers.find((p) => p.id === s.activeProviderId) ?? s.providers[0];
}

export const READER_SAME = 'same';

/** The reader's connection, or why there is none to use; undefined when no connection exists (ask_page is not offered). */
export interface ReaderChoice {
  provider?: ProviderConfig;
  /** The chosen connection is gone: said in the tool result rather than reading with another one. */
  missing?: string;
}

/** ask_page's reader: the chat's connection (`chat`, as the run uses it, else the active one) or the chosen one. */
export function readerChoice(s: Settings, chat?: ProviderConfig): ReaderChoice | undefined {
  if (!s.providers.length) return undefined;
  const choice = s.readerModel?.trim();
  if (!choice || choice === READER_SAME) {
    const provider = chat ?? activeProvider(s);
    return provider ? { provider } : undefined;
  }
  const chosen = s.providers.find((p) => p.id === choice);
  return chosen ? { provider: chosen } : { missing: 'The model connection chosen for ask_page in Settings → Model no longer exists. Ask the user to choose another one there (or "Same as the chat").' };
}

/** The connections MCP clients may hand work to, or why one chosen is gone. */
export interface DelegateChoice {
  /** The chosen connections that still exist, in the order of the saved connections. */
  providers: ProviderConfig[];
  /** A chosen connection was removed: it is left out, and the user is asked to choose again. */
  missing?: string;
}

/** delegate_task's connections: the chosen ids that are still saved connections. */
export function delegateChoice(s: Settings): DelegateChoice {
  const chosen = new Set(s.delegateModels ?? []);
  const providers = s.providers.filter((p) => chosen.has(p.id));
  const gone = chosen.size - providers.length;
  return gone > 0
    ? { providers, missing: 'A model connection chosen for delegated work in Settings → MCP connection no longer exists. Ask the user to choose again there.' }
    : { providers };
}
