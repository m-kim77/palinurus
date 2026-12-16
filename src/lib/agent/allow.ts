import { categoryOf, ruleLabel, type Decision, type RefusedReason } from '../autoallow/rules';
import { saveRule } from '../autoallow/rule-store';
import type { PressedAction } from '../autoallow/store';
import { ruleFromCard, shownText, type UserRule } from '../autoallow/user-rules';
import type { ConfirmAnswer, ConfirmDetail, ConfirmKind } from './tools';

/**
 * The user's answer to a risky-action question. Only clicks can be allowed beyond 'once'.
 * 'rule': allowed, and "Don't ask again for this button on this site" saved as the user's own rule.
 * There is no "always allow on this site": a site-wide yes skipped what the levels always ask
 * (password and card forms, a burst of presses); the user's button rules do that job instead.
 */
export type ConfirmChoice = 'deny' | 'once' | 'session' | 'rule';

export interface AllowDeps {
  /** Whether a pay or buy button is asked about every time, whatever was allowed before (the user's setting; on when absent). */
  loadPayAsked?(): Promise<boolean>;
  /** Saves a rule the user made from the approval card. */
  saveRule?(rule: UserRule): Promise<void>;
}

/** What the question may offer beyond the usual answers. */
export interface AskOffer {
  /** "Don't ask again for this button on this site". */
  rule: boolean;
}

/**
 * What the user is asked about. 'pay' is a click on a pay or buy button while the user's setting
 * says such a button is asked about every time: it can be allowed once, never beyond.
 */
export type AskKind = ConfirmKind | 'pay';

export type AskChoice = (what: string, kind: AskKind, host?: string, offer?: AskOffer) => Promise<ConfirmChoice>;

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
function parseSiteOrigin(raw?: string): string {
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

export const settingsAllowDeps: AllowDeps = {
  // Pay and buy buttons are asked about at every autonomy level. An older version could switch that off
  // (alwaysAskPay: false); that switch has no screen any more, so it is no longer obeyed.
  loadPayAsked: async () => true,
  async saveRule(rule) {
    const saved = await saveRule(rule);
    if (!saved.ok) throw new Error(saved.error);
  },
};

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

async function rememberRule(deps: AllowDeps, rule: UserRule): Promise<void> {
  try {
    await deps.saveRule?.(rule);
  } catch (e) {
    console.warn(`Palinurus: could not save the rule for "${rule.text}" on ${rule.site}; allowing this once.`, e);
  }
}

/** The user's autonomy level, as a confirmer consults it. */
export interface AutoAllowHook {
  /** Who is pressing, for the record: 'chat', or the MCP client's name. */
  by: string;
  check(action: PressedAction): Promise<Decision>;
  /** Told how each risky press ended, without its text: the MCP bridge's audit trail. */
  record?(outcome: RiskyOutcome): void;
}

/** How a risky press ended; no button text, typed text or URL path ever goes in here. */
export interface RiskyOutcome {
  decision: 'approved' | 'denied' | 'auto_allowed';
  kind: ConfirmKind;
  /** The page's origin (scheme, host, port), when known. */
  site?: string;
  /** Auto-allow only: the level and kind that covered it ("level:category"), 'user_rule' for the user's own button rule, 'session' for an earlier "allow this session". */
  rule?: string;
}

/** Why a rule that is on did not answer, for the agent reading the tool result. */
const NOT_COVERED: Record<RefusedReason, string> = {
  off: '',
  kind: " The user's permission level asks before this kind of action.",
  sensitive: ' A password or payment field is involved, so it is asked about at every level.',
  always: ' Resends that can change data are asked about at every level.',
  burst: ' Auto-allow went back to asking every time: the same button was pressed more than 10 times within a minute.',
  'rule-ask': " The user's rule asks before this button.",
  'rule-refuse': '',
};

type PressKind = 'click' | 'upload' | 'request';

async function autoDecision(auto: AutoAllowHook, what: string, detail: ConfirmDetail | undefined, kind: PressKind): Promise<Decision> {
  try {
    // Sensitive unless the caller said otherwise: a press nobody looked at is not waved through.
    return await auto.check({
      url: detail?.url,
      what,
      context: detail?.context,
      sensitive: detail?.sensitive !== false,
      tabId: detail?.tabId,
      tabTitle: detail?.tabTitle,
      by: auto.by,
      ...(kind === 'upload' ? { upload: true } : {}),
      ...(kind === 'request' ? { request: true } : {}),
    });
  } catch {
    // The rule could not be read: the user is asked, as without one.
    return { allow: false, reason: 'off' };
  }
}

function emit(auto: AutoAllowHook | undefined, kind: ConfirmKind, host: string | undefined, detail: ConfirmDetail | undefined, decision: RiskyOutcome['decision'], rule?: string): void {
  if (!auto?.record) return;
  const site = originOfUrl(detail?.url) ?? (siteKey(host) || undefined);
  try {
    auto.record({ decision, kind, ...(site ? { site } : {}), ...(rule ? { rule } : {}) });
  } catch {
    // An audit that cannot be written never stops the press.
  }
}

const ruleName = (decision: Extract<Decision, { allow: true }>): string => (decision.rule ? 'user_rule' : `${decision.level}:${decision.category}`);

const autoNote = (decision: Extract<Decision, { allow: true }>): string =>
  decision.rule
    ? `Auto-allowed without asking the user (the user's rule: "${shownText(decision.rule.text)}" on ${decision.rule.site}).`
    : `Auto-allowed without asking the user (rule: ${ruleLabel(decision.level, decision.category)}).`;
const refusedNote = (rule: UserRule | undefined): string =>
  `Not done: the user's rule refuses this ("${shownText(rule?.text ?? '')}" on ${rule?.site ?? 'this site'}); nobody was asked and nothing was pressed. Only the user can change their rules, in the Palinurus side panel.`;

/** Whether the card may offer "Don't ask again for this button on this site": a named button press, nothing sensitive, on a site a rule can name. */
function offersRule(kind: ConfirmKind, what: string, host: string | undefined, detail: ConfirmDetail | undefined): UserRule | null {
  if (kind !== 'click' || detail?.sensitive !== false) return null;
  return ruleFromCard(siteKey(host), what);
}
const WAITED_NO = "It waited for the user's confirmation in the Palinurus side panel and was not allowed.";
const WAITED_YES = "This action waited for the user's confirmation in the Palinurus side panel; the user allowed it.";

/**
 * Wraps a question to the user so that a "session" answer is remembered for later clicks in that chat,
 * and "Don't ask again for this button" is saved as the user's rule.
 * A pay or buy button is asked about every time, and its answer is not remembered, unless the user
 * turned that off. With `auto`, a click the user's autonomy level covers is answered yes without asking, and every
 * answer carries a note for the tool result: the agent reads there whether it was auto-allowed or had to wait.
 */
export function allowingConfirm(
  ask: AskChoice,
  session: SessionAllowance,
  deps: AllowDeps = settingsAllowDeps,
  auto?: AutoAllowHook,
): (what: string, kind: ConfirmKind, host?: string, detail?: ConfirmDetail) => Promise<ConfirmAnswer> {
  return async (what, kind, host, detail) => {
    const click = canAllowBeyondOnce(kind);
    const asked: AskKind = click && (await payAsked(deps, what, detail)) ? 'pay' : kind;
    const beyondOnce = canAllowBeyondOnce(asked);
    // Clicks and resends only: JavaScript is always the user's to answer, and uploads have their own confirmer (allowingUpload).
    // Judged before the session grant: the user's "always refuse" and "ask first" rules win over it too.
    const decision = auto && (click || kind === 'request') ? await autoDecision(auto, what, detail, click ? 'click' : 'request') : undefined;
    if (decision?.allow) {
      emit(auto, kind, host, detail, 'auto_allowed', ruleName(decision));
      return { ok: true, note: autoNote(decision) };
    }
    if (decision?.reason === 'rule-refuse') {
      emit(auto, kind, host, detail, 'denied', 'user_rule');
      return { ok: false, note: refusedNote(decision.rule) };
    }
    if (beyondOnce && decision?.reason !== 'rule-ask' && session.clicksAllowed) {
      emit(auto, kind, host, detail, 'auto_allowed', 'session');
      return true;
    }
    // Not where an "ask first" rule asked: a run-right-away rule would never act there.
    const offer = decision?.reason === 'rule-ask' ? null : offersRule(kind, what, host, detail);
    // The question names the step of a batch; the rules above judged the control's own name.
    const question = detail?.step ? `${what} (${detail.step})` : what;
    const choice = offer ? await ask(question, asked, host, { rule: true }) : await ask(question, asked, host);
    const why = decision ? NOT_COVERED[decision.reason] : '';
    if (choice === 'deny') {
      emit(auto, kind, host, detail, 'denied');
      return auto ? { ok: false, note: `${WAITED_NO}${why}` } : false;
    }
    if (beyondOnce && choice === 'session') session.clicksAllowed = true;
    if (offer && choice === 'rule') await rememberRule(deps, offer);
    emit(auto, kind, host, detail, 'approved');
    return auto ? { ok: true, note: `${WAITED_YES}${why}` } : true;
  };
}

/**
 * The question before a local file goes to a page. With `auto`, an upload is let through unasked
 * when the user's autonomy level covers uploads; otherwise it is asked every time.
 */
export function allowingUpload(ask: (what: string, host?: string) => Promise<boolean>, auto?: AutoAllowHook): (what: string, host?: string, detail?: ConfirmDetail) => Promise<ConfirmAnswer> {
  return async (what, host, detail) => {
    const decision = auto ? await autoDecision(auto, what, detail, 'upload') : undefined;
    if (decision?.allow) {
      emit(auto, 'upload', host, detail, 'auto_allowed', ruleName(decision));
      return { ok: true, note: autoNote(decision) };
    }
    const ok = await ask(what, host);
    emit(auto, 'upload', host, detail, ok ? 'approved' : 'denied');
    if (!auto) return ok;
    const why = decision ? NOT_COVERED[decision.reason] : '';
    return { ok, note: `${ok ? WAITED_YES : WAITED_NO}${why}` };
  };
}
