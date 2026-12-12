/**
 * get_storage, as pure text: the tab's cookies (with their flags) and web storage, values masked
 * the way request details are, plus a short list of things worth a tester's time.
 */
import { isSecretName } from '../browser/redact';
import { maskedText } from '../mask/shown';
import { looksLikeCredential } from '../read/credentials';
import { describeShape, isJwt, jwtSummary } from './value-shape';

export interface CookieInfo {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** Seconds since the epoch; -1 (or below 0) for a session cookie. */
  expires: number;
  size: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
  partitioned?: boolean;
}

export interface StorageItem {
  origin: string;
  area: 'local' | 'session';
  key: string;
  value: string;
}

/** storage: local and session storage, no cookies. */
export type StorageKind = 'cookies' | 'local' | 'session' | 'storage' | 'all';

export interface StorageArgs {
  kind: StorageKind;
  /** Lowercased part of the name. */
  filter: string;
  maxValueChars: number;
  offset: number;
  limit: number;
}

export const STORAGE_LIMITS = {
  valueDefault: 200,
  valueMin: 20,
  valueMax: 4_000,
  limitDefault: 50,
  limitMax: 200,
  /** A session-looking cookie that lives longer than this is pointed out. */
  longExpiryDays: 180,
} as const;

const KINDS: readonly StorageKind[] = ['cookies', 'local', 'session', 'storage', 'all'];
const DAY_S = 86_400;
const SESSION_WORDS = /sess|sid|auth|login|remember|jwt/i;

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

export function readStorageArgs(args: Record<string, unknown>): StorageArgs {
  const kind = String(args.kind ?? 'all').trim().toLowerCase();
  return {
    kind: KINDS.includes(kind as StorageKind) ? (kind as StorageKind) : 'all',
    filter: typeof args.filter === 'string' ? args.filter.trim().toLowerCase() : '',
    maxValueChars: clamp(Math.floor(Number(args.max_value_chars) || STORAGE_LIMITS.valueDefault), STORAGE_LIMITS.valueMin, STORAGE_LIMITS.valueMax),
    offset: Math.max(0, Math.floor(Number(args.offset) || 0)),
    limit: clamp(Math.floor(Number(args.limit) || STORAGE_LIMITS.limitDefault), 1, STORAGE_LIMITS.limitMax),
  };
}

const credentialName = (name: string) => looksLikeCredential(name) || isSecretName(name);
const sessionLooking = (name: string) => credentialName(name) || SESSION_WORDS.test(name);

function cut(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}… (${value.length} chars)` : value;
}

function hidden(value: string): string {
  const jwt = jwtSummary(value);
  return `(hidden: ${describeShape(value)}${jwt ? ` — ${jwt}` : ''})`;
}

/** A value as the model may see it: hidden with its shape, partly masked, or as it is (a site the user opened up). */
export function shownValue(v: { name: string; value: string; cookie: boolean }, opts: { raw: boolean; maxChars: number; mask?: (s: string) => string }): string {
  const typed = opts.mask ?? ((s: string) => s);
  if (opts.raw) return cut(typed(v.value), opts.maxChars);
  if (v.cookie || credentialName(v.name) || isJwt(v.value)) return hidden(v.value);
  const masked = typed(maskedText(v.value, 'storage-value'));
  return masked === v.value ? cut(v.value, opts.maxChars) : `${cut(masked, opts.maxChars)} (credential-like parts hidden)`;
}

function cookieNotes(c: CookieInfo, opts: { now: number; https: boolean }): string[] {
  const out: string[] = [];
  const session = sessionLooking(c.name);
  if (session && !c.httpOnly) out.push(`Cookie "${c.name}" looks like a session cookie but has no HttpOnly: page scripts can read it. Verify whether it is a credential.`);
  if (session && opts.https && !c.secure) out.push(`Cookie "${c.name}" looks like a session cookie but has no Secure flag: check whether it can travel over plain http.`);
  if (c.sameSite === 'None') out.push(`Cookie "${c.name}" is SameSite=None: it is sent with cross-site requests too. Check whether requests that change data accept it without a CSRF token.`);
  if (session && c.expires > 0 && c.expires - opts.now / 1000 > STORAGE_LIMITS.longExpiryDays * DAY_S) {
    out.push(`Cookie "${c.name}" looks like a session cookie and expires ${new Date(c.expires * 1000).toISOString().slice(0, 10)}: verify whether logging out or a password change ends it.`);
  }
  return out;
}

function itemNote(i: StorageItem): string | undefined {
  const tokenLike = credentialName(i.key) || isJwt(i.value) || maskedText(i.value) !== i.value;
  if (!tokenLike) return undefined;
  const area = i.area === 'local' ? 'localStorage' : 'sessionStorage';
  return `Key "${i.key}" in ${area} of ${i.origin} holds what looks like a token: any script on the page (an XSS) can read it. Verify what it grants and whether it outlives logout.`;
}

/** Things worth verifying, worded as such. */
export function storageObservations(cookies: readonly CookieInfo[], items: readonly StorageItem[], opts: { now: number; https: boolean }): string[] {
  const notes = [...cookies.flatMap((c) => cookieNotes(c, opts)), ...items.flatMap((i) => itemNote(i) ?? [])];
  return [...new Set(notes)];
}

export interface StorageInput {
  cookies: readonly CookieInfo[];
  items: readonly StorageItem[];
  /** Lines about what could not be read or was left out. */
  notes: readonly string[];
}

export interface StorageTextOptions {
  /** Whether values at this address may be shown unmasked (rawRequestSites). */
  rawFor: (url: string) => boolean;
  /** Typed and vault secrets: hidden in values and names, raw sites included. */
  mask?: (s: string) => string;
  now: number;
  https: boolean;
}

interface Row {
  group: string;
  line: string;
}

function cookieFlags(c: CookieInfo): string {
  return [c.httpOnly ? 'HttpOnly' : '', c.secure ? 'Secure' : '', c.sameSite ? `SameSite=${c.sameSite}` : '', c.partitioned ? 'partitioned' : ''].filter(Boolean).join(' ') || 'no flags';
}

function cookieRow(c: CookieInfo, args: StorageArgs, opts: StorageTextOptions): Row {
  const expiry = c.expires > 0 ? `expires ${new Date(c.expires * 1000).toISOString()}` : 'session (no expiry)';
  const url = `${c.secure ? 'https' : 'http'}://${c.domain.replace(/^\./, '')}${c.path}`;
  const value = shownValue({ name: c.name, value: c.value, cookie: true }, { raw: opts.rawFor(url), maxChars: args.maxValueChars, mask: opts.mask });
  return { group: '--- Cookies (sent to this page and its frames) ---', line: `${c.name} · ${c.domain} ${c.path} · ${expiry} · ${c.size} B · ${cookieFlags(c)} · ${value}` };
}

/** A storage key as the model may see it: a key can hold a credential too (firebase:authUser:<apiKey>). */
function shownKey(i: StorageItem, opts: StorageTextOptions): string {
  const typed = opts.mask ?? ((s: string) => s);
  return typed(opts.rawFor(i.origin) ? i.key : maskedText(i.key));
}

function itemRow(i: StorageItem, args: StorageArgs, opts: StorageTextOptions): Row {
  const value = shownValue({ name: i.key, value: i.value, cookie: false }, { raw: opts.rawFor(i.origin), maxChars: args.maxValueChars, mask: opts.mask });
  return { group: `--- ${i.area === 'local' ? 'localStorage' : 'sessionStorage'} of ${i.origin} ---`, line: `${shownKey(i, opts)} · ${i.key.length + i.value.length} chars · ${value}` };
}

const wants = (args: StorageArgs, kind: StorageKind) => args.kind === 'all' || args.kind === kind || (args.kind === 'storage' && kind !== 'cookies');
const named = (args: StorageArgs, name: string) => !args.filter || name.toLowerCase().includes(args.filter);

function pageLines(rows: readonly Row[]): string[] {
  return rows.flatMap((r, i) => (i === 0 || rows[i - 1].group !== r.group ? [r.group, r.line] : [r.line]));
}

export function storageText(input: StorageInput, args: StorageArgs, opts: StorageTextOptions): string {
  const cookies = wants(args, 'cookies') ? input.cookies.filter((c) => named(args, c.name)) : [];
  // Names are searched as shown: a filter must not tell whether a hidden part of a key is there.
  const items = input.items.filter((i) => wants(args, i.area) && named(args, shownKey(i, opts)));
  const rows = [...cookies.map((c) => cookieRow(c, args, opts)), ...items.map((i) => itemRow(i, args, opts))];
  const notes = input.notes.length ? ['', ...input.notes] : [];
  if (!rows.length) return [`No cookies or storage entries match (kind ${args.kind}${args.filter ? ', names containing the filter' : ''}).`, ...notes].join('\n');
  if (args.offset >= rows.length) return `There are only ${rows.length} matching entries; offset ${args.offset} is past the end.`;
  const page = rows.slice(args.offset, args.offset + args.limit);
  const end = args.offset + page.length;
  const observations = storageObservations(cookies, items.map((i) => ({ ...i, key: shownKey(i, opts) })), opts);
  return [
    `Cookies and storage of this tab, ${args.offset + 1}-${end} of ${rows.length}.${end < rows.length ? ` Next page: offset=${end}.` : ''} Read only: nothing was sent to the site.`,
    'Cookie values and credential-like storage values are hidden unless the user opened the site up; hidden values say what they look like.',
    ...pageLines(page),
    ...notes,
    ...(observations.length ? ['', 'To verify (observations, not confirmed issues):', ...observations.map((o) => `- ${o}`)] : []),
  ].join('\n');
}
