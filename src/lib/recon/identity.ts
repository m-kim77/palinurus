/**
 * The two-account comparison, as pure functions: identities the user captured (cookies and an
 * Authorization header of one site), how a resend wears one (only on that registrable site), and
 * how an answer compares with the original (same data, different, denied, sent to a login page).
 * The model only ever sees identity names.
 */
import type { RequestShape } from './changes';
import { CREDENTIAL_HEADER } from '../resend/request';
import { isSecretName } from '../browser/redact';
import { compareResponses } from './compare';
import { bodyFieldNames } from './endpoints';
import { registrableSite } from './target';

export interface IdentityCookie {
  name: string;
  value: string;
  /** As the browser reports it: a leading dot (or not) for a domain cookie, a bare host for a host-only one. */
  domain: string;
  path: string;
  secure: boolean;
  /** CDP's word for a host-only cookie; absent: read from the domain's leading dot. */
  hostOnly?: boolean;
}

export interface Identity {
  name: string;
  /** Registrable site it was captured on, e.g. shop.test. */
  site: string;
  cookies: IdentityCookie[];
  authorization?: string;
  /**
   * Origin (scheme, host, port) of the request the Authorization was captured from. It goes only to
   * https on the identity's site, or over http to a localhost-style host when captured over http.
   * Absent (stored before origins were kept): the Authorization is sent nowhere.
   */
  authorizationOrigin?: string;
  capturedAt: number;
}

/** What a resend record keeps of the identity it wore: never its values. */
export interface IdentityRef {
  name: string;
  site: string;
  capturedAt: number;
}

export type AsTarget = Identity | 'anonymous';

export const IDENTITY_LIMITS = { max: 5, nameMax: 40 } as const;
export const ANONYMOUS = 'anonymous';
const HOW_TO_ADD = 'The user adds one in the Palinurus side panel: Developer tools → Resend → "Save this tab\'s login as identity B", while logged in as that account in this tab.';
const LOGIN_PATH = /\/(?:log-?in|sign-?in|auth|sso|session\/new|account\/login)\b/i;
const LOGIN_FORM = /<form\b[\s\S]{0,2000}?type=["']?password/i;

export function identityNameError(name: string, existing: readonly Identity[]): string | undefined {
  const n = name.trim();
  if (!n) return 'Give the identity a name, e.g. B.';
  if (n.toLowerCase() === ANONYMOUS) return '"anonymous" is reserved for sending without any login.';
  if (n.length > IDENTITY_LIMITS.nameMax) return `Keep the name to ${IDENTITY_LIMITS.nameMax} characters.`;
  if (existing.some((i) => i.name.toLowerCase() === n.toLowerCase())) return `An identity named "${n}" already exists; delete it first or pick another name.`;
  return undefined;
}

/** The identity `as` names among the site's identities, "anonymous", or an error naming how to add one. */
export function resolveAs(as: string, identities: readonly Identity[]): AsTarget | { error: string } {
  const n = as.trim();
  if (n.toLowerCase() === ANONYMOUS) return ANONYMOUS;
  const found = identities.find((i) => i.name.toLowerCase() === n.toLowerCase());
  if (found) return found;
  const names = identities.map((i) => `"${i.name}"`).join(', ');
  return { error: `No identity "${n}" for this site${names ? ` (there are ${names})` : ''}. ${HOW_TO_ADD} as: "anonymous" sends without any login.` };
}

export function identityRef(who: Identity): IdentityRef {
  return { name: who.name, site: who.site, capturedAt: who.capturedAt };
}

/**
 * The identity a resend record wore, as it is stored now; an error when it was deleted or captured
 * again since (its values then are not the ones the record was sent with).
 */
export function resolveRef(ref: IdentityRef, identities: readonly Identity[], recordId: string): Identity | { error: string } {
  const found = identities.find((i) => i.name.toLowerCase() === ref.name.toLowerCase() && i.site === ref.site);
  const again = `Pass as: "${ref.name}" to send it with the identity as it is now, another identity name, or "anonymous".`;
  if (!found) return { error: `Not sent: [${recordId}] was sent as identity "${ref.name}", which no longer exists. Its values are not kept with the record. ${HOW_TO_ADD} Or pass as with another identity name, or "anonymous".` };
  if (found.capturedAt !== ref.capturedAt) return { error: `Not sent: identity "${ref.name}" was captured again after [${recordId}] was sent, so it may be another account now. ${again}` };
  return found;
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function domainMatches(c: IdentityCookie, host: string): boolean {
  const domain = c.domain.toLowerCase().replace(/^\./, '');
  const hostOnly = c.hostOnly ?? !c.domain.startsWith('.');
  return hostOnly ? host === domain : host === domain || host.endsWith(`.${domain}`);
}

function pathMatches(cookiePath: string, path: string): boolean {
  if (path === cookiePath) return true;
  if (!path.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || path[cookiePath.length] === '/';
}

/** The Cookie header the browser would send to `url` from these cookies. */
export function cookieHeaderFor(cookies: readonly IdentityCookie[], url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return '';
  }
  const host = u.hostname.toLowerCase();
  return cookies
    .filter((c) => domainMatches(c, host) && pathMatches(c.path || '/', u.pathname || '/') && (!c.secure || u.protocol === 'https:'))
    .map((c) => `${c.name}=${c.value}`)
    .join('; ');
}

/** Shortest cookie value hidden on its own; shorter ones ("1", "en") would blank ordinary text. */
const MIN_HIDDEN_COOKIE_VALUE = 6;
const LOOPBACK_V4 = /^127(?:\.\d{1,3}){3}$/;

/** localhost, *.localhost, 127.x.x.x and [::1]: plain http there never leaves the machine. */
export function isLocalHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === 'localhost' || h.endsWith('.localhost') || LOOPBACK_V4.test(h) || h === '[::1]';
}

/** Whether an Authorization captured from `origin` may go to `url` (same registrable site assumed). */
export function authorizationGoesTo(origin: string | undefined, url: string): boolean {
  if (!origin) return false;
  let from: URL;
  let to: URL;
  try {
    from = new URL(origin);
    to = new URL(url);
  } catch {
    return false;
  }
  if (registrableSite(from.hostname) !== registrableSite(to.hostname)) return false;
  if (to.protocol === 'https:') return true;
  return to.protocol === 'http:' && from.protocol === 'http:' && isLocalHost(to.hostname) && to.host === from.host;
}

function withheldWords(who: Identity): string {
  const from = who.authorizationOrigin ? `captured from ${who.authorizationOrigin}` : 'saved before Palinurus kept where it was captured';
  return `the Authorization of identity "${who.name}" was not sent: it was ${from}, and it goes only to https on ${who.site} (plain http only to the localhost-style host it was captured from). A "denied" answer may come from that; the user can save the identity again.`;
}

const isCredentialName = (name: string) => CREDENTIAL_HEADER.test(name) || isSecretName(name);

/**
 * Credential-named query parameters and top-level body fields of the request: `as` and anonymous
 * leave them as recorded (the URL and body are not rewritten), so the result names them.
 */
export function credentialsLeft(req: RequestShape): string[] {
  let query: string[] = [];
  try {
    query = [...new Set(new URL(req.url).searchParams.keys())];
  } catch {
    query = [];
  }
  const body = [...new Set(bodyFieldNames(req.body))];
  return [...query.filter(isCredentialName).map((n) => `${n} (URL query)`), ...body.filter(isCredentialName).map((n) => `${n} (body)`)];
}

export type Substituted = { ok: true; request: RequestShape; secrets: string[]; removed: string[]; left: string[]; withheld?: string } | { ok: false; error: string };

/**
 * The request with every recorded credential header removed and, for an identity, its Cookie and
 * Authorization put in (only for an address on its registrable site). The URL and body stay as
 * recorded: `left` names their credential-named parts. `secrets`: values to keep out of every result.
 */
export function substituteIdentity(req: RequestShape, who: AsTarget): Substituted {
  // Every recorded credential header goes, not only Cookie and Authorization: an X-Auth-Token of the
  // recorded account left in place would make "as B" or "anonymous" look like it got A's data.
  const kept = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !CREDENTIAL_HEADER.test(k)));
  const removed = Object.keys(req.headers).filter((k) => CREDENTIAL_HEADER.test(k) && !/^(?:cookie|authorization)$/i.test(k));
  const left = credentialsLeft(req);
  if (who === ANONYMOUS) return { ok: true, request: { ...req, headers: kept }, secrets: [], removed, left };
  const host = hostOf(req.url);
  const site = host ? registrableSite(host) : '';
  if (!site || site !== who.site) return { ok: false, error: `Not sent: identity "${who.name}" was captured on ${who.site}; ${host ?? req.url} is another site. An identity is only used on the site it was captured on.` };
  const cookie = cookieHeaderFor(who.cookies, req.url);
  const authorization = who.authorization && authorizationGoesTo(who.authorizationOrigin, req.url) ? who.authorization : undefined;
  const headers = { ...kept, ...(cookie ? { Cookie: cookie } : {}), ...(authorization ? { Authorization: authorization } : {}) };
  const secrets = [
    ...who.cookies.map((c) => c.value).filter((v) => v.length >= MIN_HIDDEN_COOKIE_VALUE),
    ...who.cookies.map((c) => `${c.name}=${c.value}`),
    ...(cookie ? [cookie] : []),
    ...(who.authorization ? [who.authorization, who.authorization.replace(/^\S+\s+/, '')] : []),
  ];
  const withheld = who.authorization && !authorization ? withheldWords(who) : undefined;
  return { ok: true, request: { ...req, headers }, secrets: secrets.filter(Boolean), removed, left, ...(withheld ? { withheld } : {}) };
}

type LoggedRequest = { url: string; startedAt: number; requestHeaders: Record<string, string>; resentFrom?: string; asIdentity?: string };

const authOf = (h: Record<string, string>) => Object.entries(h).find(([k]) => k.toLowerCase() === 'authorization')?.[1];

/** The Authorization header of the newest recorded request to `site` that carried one, and that request's origin. */
export function latestAuthorizationFrom(entries: readonly LoggedRequest[], site: string): { value: string; origin: string } | undefined {
  const found = [...entries]
    // A request Palinurus resent may have worn another identity: only the page's own requests count.
    .filter((e) => !e.resentFrom && !e.asIdentity)
    .filter((e) => {
      const host = hostOf(e.url);
      return host && registrableSite(host) === site && authOf(e.requestHeaders);
    })
    .sort((a, b) => b.startedAt - a.startedAt)[0];
  return found ? { value: authOf(found.requestHeaders)!, origin: new URL(found.url).origin } : undefined;
}

/** The Authorization header of the newest recorded request to `site` that carried one. */
export function latestAuthorization(entries: readonly LoggedRequest[], site: string): string | undefined {
  return latestAuthorizationFrom(entries, site)?.value;
}

export type Verdict = 'same data came back' | 'different' | 'denied' | 'redirected to login' | 'error';

export interface Answer {
  status?: number;
  body?: string;
  location?: string;
  error?: string;
}

function sameData(a: string, b: string): boolean {
  if (a.trim() === b.trim()) return true;
  const c = compareResponses({ headers: {}, body: a }, { headers: {}, body: b });
  return !!c.json && !c.json.added.length && !c.json.removed.length && !c.json.changed.length;
}

/** How an answer as another identity compares with the original answer. */
export function classifyAccess(before: Answer, after: Answer): Verdict {
  if (after.error || after.status == null) return 'error';
  if (after.status === 401 || after.status === 403) return 'denied';
  if (after.status >= 300 && after.status < 400) return after.location && LOGIN_PATH.test(after.location) ? 'redirected to login' : 'different';
  if (after.body && LOGIN_FORM.test(after.body) && !(before.body && LOGIN_FORM.test(before.body))) return 'redirected to login';
  if (after.status === before.status && sameData(before.body ?? '', after.body ?? '')) return 'same data came back';
  return 'different';
}

export interface AccessRow {
  id: string;
  method: string;
  url: string;
  before?: { status?: number; length?: number };
  after?: { status?: number; length?: number };
  verdict?: Verdict;
  /** For the first differing rows: which JSON keys differ. */
  keyDiff?: string;
  /** Why it was not sent. */
  skipped?: string;
  error?: string;
  /** How the bodies were compared when one of them was cut. */
  note?: string;
}

const cell = (s?: { status?: number; length?: number }) => (s ? `${s.status ?? '—'}, ${s.length ?? 0} B` : '—');

export function accessText(rows: readonly AccessRow[], as: string): string {
  const lines = rows.map((r) => {
    if (r.skipped) return `[${r.id}] ${r.method} ${r.url} | skipped: ${r.skipped}. Resend it on its own with resend_request with as: "${as}" (it is asked about first when it can change data).`;
    const main = `[${r.id}] ${r.method} ${r.url} | ${cell(r.before)} | ${cell(r.after)} | ${r.verdict ?? 'error'}${r.error ? ` (${r.error})` : ''}${r.note ? ` (${r.note})` : ''}`;
    return r.keyDiff ? `${main}\n    JSON keys: ${r.keyDiff}` : main;
  });
  const counts = rows.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.skipped ? 'skipped' : r.verdict ?? 'error']: (acc[r.skipped ? 'skipped' : r.verdict ?? 'error'] ?? 0) + 1 }), {});
  return [
    `Access compared as ${as}: ${Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(', ')}.`,
    'request | original status, length in bytes | new status, length in bytes | verdict (whole bodies compared)',
    ...lines,
    '"same data came back" for another account can mean missing access control; verify it before reporting. Each resend is recorded (see list_requests).',
  ].join('\n');
}
