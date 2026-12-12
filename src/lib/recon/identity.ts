/**
 * The two-account comparison, as pure functions: identities the user captured (cookies and an
 * Authorization header of one site), how a resend wears one (only on that registrable site), and
 * how an answer compares with the original (same data, different, denied, sent to a login page).
 * The model only ever sees identity names.
 */
import type { RequestShape } from './changes';
import { CREDENTIAL_HEADER } from '../resend/request';
import { compareResponses } from './compare';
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
  /** Captured on an https page: its Authorization never goes to a plain http address. */
  secureOnly?: boolean;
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

export type Substituted = { ok: true; request: RequestShape; secrets: string[]; removed: string[] } | { ok: false; error: string };

/**
 * The request with its recorded Cookie and Authorization replaced by the identity's (or dropped,
 * for anonymous); only for an address on the identity's registrable site. `secrets`: values to
 * keep out of every result.
 */
export function substituteIdentity(req: RequestShape, who: AsTarget): Substituted {
  // Every recorded credential goes, not only Cookie and Authorization: an X-Auth-Token of the
  // recorded account left in place would make "as B" or "anonymous" look like it got A's data.
  const kept = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !CREDENTIAL_HEADER.test(k)));
  const removed = Object.keys(req.headers).filter((k) => CREDENTIAL_HEADER.test(k) && !/^(?:cookie|authorization)$/i.test(k));
  if (who === ANONYMOUS) return { ok: true, request: { ...req, headers: kept }, secrets: [], removed };
  const host = hostOf(req.url);
  const site = host ? registrableSite(host) : '';
  if (!site || site !== who.site) return { ok: false, error: `Not sent: identity "${who.name}" was captured on ${who.site}; ${host ?? req.url} is another site. An identity is only used on the site it was captured on.` };
  const cookie = cookieHeaderFor(who.cookies, req.url);
  const plainHttp = req.url.toLowerCase().startsWith('http:');
  const authorization = who.authorization && !(who.secureOnly && plainHttp) ? who.authorization : undefined;
  const headers = { ...kept, ...(cookie ? { Cookie: cookie } : {}), ...(authorization ? { Authorization: authorization } : {}) };
  const secrets = [
    ...who.cookies.map((c) => c.value).filter((v) => v.length >= MIN_HIDDEN_COOKIE_VALUE),
    ...who.cookies.map((c) => `${c.name}=${c.value}`),
    ...(cookie ? [cookie] : []),
    ...(who.authorization ? [who.authorization, who.authorization.replace(/^\S+\s+/, '')] : []),
  ];
  return { ok: true, request: { ...req, headers }, secrets: secrets.filter(Boolean), removed };
}

/** The Authorization header of the newest recorded request to `site` that carried one. */
export function latestAuthorization(
  entries: readonly { url: string; startedAt: number; requestHeaders: Record<string, string>; resentFrom?: string; asIdentity?: string }[],
  site: string,
): string | undefined {
  const auth = (h: Record<string, string>) => Object.entries(h).find(([k]) => k.toLowerCase() === 'authorization')?.[1];
  return [...entries]
    // A request Palinurus resent may have worn another identity: only the page's own requests count.
    .filter((e) => !e.resentFrom && !e.asIdentity)
    .filter((e) => {
      const host = hostOf(e.url);
      return host && registrableSite(host) === site && auth(e.requestHeaders);
    })
    .sort((a, b) => b.startedAt - a.startedAt)
    .map((e) => auth(e.requestHeaders))[0];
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
}

const cell = (s?: { status?: number; length?: number }) => (s ? `${s.status ?? '—'}, ${s.length ?? 0} B` : '—');

export function accessText(rows: readonly AccessRow[], as: string): string {
  const lines = rows.map((r) => {
    if (r.skipped) return `[${r.id}] ${r.method} ${r.url} | skipped: ${r.skipped}. Resend it on its own with resend_request with as: "${as}" (it is asked about first when it can change data).`;
    const main = `[${r.id}] ${r.method} ${r.url} | ${cell(r.before)} | ${cell(r.after)} | ${r.verdict ?? 'error'}${r.error ? ` (${r.error})` : ''}`;
    return r.keyDiff ? `${main}\n    JSON keys: ${r.keyDiff}` : main;
  });
  const counts = rows.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.skipped ? 'skipped' : r.verdict ?? 'error']: (acc[r.skipped ? 'skipped' : r.verdict ?? 'error'] ?? 0) + 1 }), {});
  return [
    `Access compared as ${as}: ${Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(', ')}.`,
    'request | original status, length | new status, length | verdict',
    ...lines,
    '"same data came back" for another account can mean missing access control; verify it before reporting. Each resend is recorded (see list_requests).',
  ].join('\n');
}
