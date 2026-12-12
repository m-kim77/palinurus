import { loadSettings, saveSettings } from '../settings-store';
import { categoryOf, ruleLabel, type Decision } from '../autoallow/rules';
import type { PressedAction } from '../autoallow/store';
import type { ConfirmAnswer, ConfirmDetail, ConfirmKind } from './tools';

/** The user's answer to a risky-action question. Only clicks can be allowed beyond 'once'. */
export type ConfirmChoice = 'deny' | 'once' | 'session' | 'site';

export interface AllowDeps {
  loadSites(): Promise<readonly string[]>;
  saveSite(host: string): Promise<void>;
  /** Whether a pay or buy button is asked about every time, whatever was allowed before (the user's setting; on when absent). */
  loadPayAsked?(): Promise<boolean>;
}

/**
 * What the user is asked about. 'pay' is a click on a pay or buy button while the user's setting
 * says such a button is asked about every time: it can be allowed once, never beyond.
 */
export type AskKind = ConfirmKind | 'pay';

export type AskChoice = (what: string, kind: AskKind, host?: string) => Promise<ConfirmChoice>;

/**
 * "Allow this session" for one chat or one MCP client: an answer given in one is not an answer
 * for another, so each gets its own and a new chat starts with a new one.
 */
export interface SessionAllowance {
  clicksAllowed: boolean;
}

export function newSessionAllowance(): SessionAllowance {
  return { clicksAllowed: false };
}

export function canAllowBeyondOnce(kind: AskKind): boolean {
  return kind === 'click';
}

/**
 * An entry that names one site: a bare label like "com" (from an imported or hand-edited
 * backup) would match a whole top-level domain, so only dotted hosts, localhost and IPv6 count.
 */
function isSiteHost(hostname: string): boolean {
  return hostname.includes('.') || hostname === 'localhost' || hostname.startsWith('[');
}

/** Strict parser for an http(s) origin string (scheme + host + optional port, no path/query/hash). */
export function parseSiteOrigin(raw?: string): string {
  const s = (raw ?? '').trim();
  if (!/^https?:\/\/[^/\s?#]+$/i.test(s)) return '';
  try {
    const u = new URL(s);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return '';
    if (!isSiteHost(u.hostname.toLowerCase())) return '';
    return u.origin.toLowerCase();
  } catch {
    return '';
  }
}

export function originOfUrl(url?: string): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !isSiteHost(u.hostname.toLowerCase())) return undefined;
    return u.origin.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * Normalizes a site key to an exact http(s) origin.
 * Accepts full origins / http(s) URLs, and migrates legacy host-only stored values (e.g. "example.com") to "https://example.com".
 */
export function siteKey(site?: string): string {
  const s = (site ?? '').trim();
  if (!s) return '';
  const strict = parseSiteOrigin(s);
  if (strict) return strict;
  if (/^https?:\/\//i.test(s)) return originOfUrl(s) ?? '';
  if (s.includes('://')) return '';
  return parseSiteOrigin(`https://${s}`);
}

export function hostOfUrl(url?: string): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.host : undefined;
  } catch {
    return undefined;
  }
}

export function siteAllowed(origin: string | undefined, sites: readonly string[]): boolean {
  const cur = siteKey(origin);
  if (!cur) return false;
  return sites.some((entry) => {
    const allowed = siteKey(entry);
    return !!allowed && cur === allowed;
  });
}

export function withSite(sites: readonly string[], site: string): string[] {
  const key = siteKey(site);
  if (!key) return [...sites];
  const normalized = [...new Set(sites.map((s) => siteKey(s)).filter(Boolean))];
  return normalized.includes(key) ? normalized : [...normalized, key];
}

export function withoutSite(sites: readonly string[], site: string): string[] {
  const key = siteKey(site);
  return sites.filter((s) => s !== site && (!key || siteKey(s) !== key));
}

export const settingsSites: AllowDeps = {
  loadSites: async () => (await loadSettings()).allowedRiskySites ?? [],
  // Pay and buy buttons are asked about at every autonomy level. An older version could switch that off
  // (alwaysAskPay: false); that switch has no screen any more, so it is no longer obeyed.
  loadPayAsked: async () => true,
  async saveSite(host) {
    const s = await loadSettings();
    await saveSettings({ ...s, allowedRiskySites: withSite(s.allowedRiskySites ?? [], host) });
  },
};

async function siteListOrEmpty(deps: AllowDeps): Promise<readonly string[]> {
  try {
    return await deps.loadSites();
  } catch (e) {
    console.warn('Palinurus: could not read the allowed sites; asking instead.', e);
    return [];
  }
}

/** A pay or buy button, read as auto-allow reads it: from its name and whatever else marked the press as risky. */
async function payAsked(deps: AllowDeps, what: string, detail?: ConfirmDetail): Promise<boolean> {
  if (categoryOf(`${what} ${detail?.context ?? ''}`) !== 'pay') return false;
  try {
    return (await deps.loadPayAsked?.()) !== false;
  } catch (e) {
    console.warn('Palinurus: could not read whether pay buttons are always asked about; asking.', e);
    return true;
  }
}

async function rememberSite(deps: AllowDeps, host: string): Promise<void> {
  try {
    await deps.saveSite(siteKey(host));
  } catch (e) {
    console.warn(`Palinurus: could not save "always allow" for ${host}; allowing this once.`, e);
  }
}

/** The user's autonomy level, as a confirmer consults it. */
export interface AutoAllowHook {
  /** Who is pressing, for the record: 'chat', or the MCP client's name. */
  by: string;
  check(action: PressedAction): Promise<Decision>;
}

type RefusedReason = Extract<Decision, { allow: false }>['reason'];

/** Why a rule that is on did not answer, for the agent reading the tool result. */
const NOT_COVERED: Record<RefusedReason, string> = {
  off: '',
  kind: " The user's autonomy level asks before this kind of action.",
  pay: ' Payments and purchases are never auto-allowed.',
  sensitive: ' A password or payment field is involved, so auto-allow does not apply.',
  burst: ' Auto-allow went back to asking every time: the same button was pressed more than 10 times within a minute.',
};

async function autoDecision(auto: AutoAllowHook, what: string, detail?: ConfirmDetail, upload = false): Promise<Decision> {
  try {
    // Sensitive unless the caller said otherwise: a press nobody looked at is not waved through.
    return await auto.check({ url: detail?.url, what, context: detail?.context, sensitive: detail?.sensitive !== false, tabId: detail?.tabId, tabTitle: detail?.tabTitle, by: auto.by, ...(upload ? { upload: true } : {}) });
  } catch {
    // The rule could not be read: the user is asked, as without one.
    return { allow: false, reason: 'off' };
  }
}

const autoNote = (decision: Extract<Decision, { allow: true }>): string => `Auto-allowed without asking the user (rule: ${ruleLabel(decision.level, decision.category)}).`;
const WAITED_NO = "It waited for the user's confirmation in the Palinurus side panel and was not allowed.";
const WAITED_YES = "This action waited for the user's confirmation in the Palinurus side panel; the user allowed it.";

/**
 * Wraps a question to the user so that "session" and "site" answers are remembered for later clicks.
 * A pay or buy button is asked about every time, and its answer is not remembered, unless the user
 * turned that off. With `auto`, a click the user's autonomy level covers is answered yes without asking, and every
 * answer carries a note for the tool result: the agent reads there whether it was auto-allowed or had to wait.
 */
export function allowingConfirm(
  ask: AskChoice,
  session: SessionAllowance,
  deps: AllowDeps = settingsSites,
  auto?: AutoAllowHook,
): (what: string, kind: ConfirmKind, host?: string, detail?: ConfirmDetail) => Promise<ConfirmAnswer> {
  return async (what, kind, host, detail) => {
    const click = canAllowBeyondOnce(kind);
    const asked: AskKind = click && (await payAsked(deps, what, detail)) ? 'pay' : kind;
    const beyondOnce = canAllowBeyondOnce(asked);
    if (beyondOnce) {
      if (session.clicksAllowed) return true;
      if (siteAllowed(host, await siteListOrEmpty(deps))) return true;
    }
    // Clicks and resends only: JavaScript is always the user's to answer, and uploads have their own confirmer (allowingUpload).
    const decision = auto && (click || kind === 'request') ? await autoDecision(auto, what, detail) : undefined;
    if (decision?.allow) return { ok: true, note: autoNote(decision) };
    // The question names the step of a batch; the rules above judged the control's own name.
    const choice = await ask(detail?.step ? `${what} (${detail.step})` : what, asked, host);
    const why = decision ? NOT_COVERED[decision.reason] : '';
    if (choice === 'deny') return auto ? { ok: false, note: `${WAITED_NO}${why}` } : false;
    if (beyondOnce && choice === 'session') session.clicksAllowed = true;
    if (beyondOnce && choice === 'site' && siteKey(host)) await rememberSite(deps, host as string);
    return auto ? { ok: true, note: `${WAITED_YES}${why}` } : true;
  };
}

/**
 * The question before a local file goes to a page. With `auto`, an upload is let through unasked
 * when the user's autonomy level covers uploads; otherwise it is asked every time.
 */
export function allowingUpload(ask: (what: string, host?: string) => Promise<boolean>, auto?: AutoAllowHook): (what: string, host?: string, detail?: ConfirmDetail) => Promise<ConfirmAnswer> {
  return async (what, host, detail) => {
    const decision = auto ? await autoDecision(auto, what, detail, true) : undefined;
    if (decision?.allow) return { ok: true, note: autoNote(decision) };
    const ok = await ask(what, host);
    if (!auto) return ok;
    const why = decision ? NOT_COVERED[decision.reason] : '';
    return { ok, note: `${ok ? WAITED_YES : WAITED_NO}${why}` };
  };
}
