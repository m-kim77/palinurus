/**
 * Values that may be credentials (CSRF tokens, session ids, API keys, hidden and password field values)
 * are hidden from the model unless the user opened the page's site up for raw requests
 * (Settings → rawRequestSites, the same rule as get_request and list_requests).
 */
import type { PageSnapshot } from '../browser/injected';

export const CREDENTIAL_MASK = '••••';

const CREDENTIAL_WORDS = new Set(['cookie', 'token', 'csrf', 'xsrf', 'auth', 'authorization', 'secret', 'password', 'passwd', 'pwd', 'session', 'nonce', 'key', 'apikey', 'jwt', 'bearer', 'otp']);
const CREDENTIAL_PREFIXES = ['csrf', 'xsrf', 'session', 'passw', 'secret'];
const CREDENTIAL_PARTS = ['sessid', 'token'];

/** The words of an attribute or field name: split at -, _, :, ., spaces and camelCase humps, lowercased. */
function nameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[-_:.\s]+/)
    .map((w) => w.toLowerCase())
    .filter(Boolean);
}

/** Whether a name (attribute, input name, meta name) reads like it holds a credential: token, csrf, auth, key, session… */
export function looksLikeCredential(name: string): boolean {
  return nameWords(name).some((w) => CREDENTIAL_WORDS.has(w) || CREDENTIAL_PREFIXES.some((p) => w.startsWith(p)) || CREDENTIAL_PARTS.some((p) => w.includes(p)));
}

/** Characters of a hidden input's value shown in the snapshot's forms section (after masking). */
export const HIDDEN_VALUE_CHARS = 120;

export interface CredentialMasking {
  /** The page's site is one the user opened up: credential-like values are shown. */
  reveal: boolean;
  /** Vault and typed-secret masking, applied before any value is cut. */
  mask?: (s: string) => string;
}

function cut(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…(+${value.length - max} chars)` : value;
}

/** A `data-*=value` pair of a full-level hint whose name reads like a credential gets its value hidden. */
function maskHint(hint: string, m: CredentialMasking): string {
  const masked = m.reveal ? hint : hint.replace(/(^|\s)(data-[\w-]+)=(\S+)/g, (whole, sp: string, name: string) => (looksLikeCredential(name) ? `${sp}${name}=${CREDENTIAL_MASK}` : whole));
  return m.mask ? m.mask(masked) : masked;
}

/**
 * The snapshot with its credential-like values hidden: the values of its forms' hidden inputs, and
 * credential-like data-* values in full-level hints; vault secrets masked before a long value is cut.
 * The same object when nothing changes.
 */
export function maskSnapshotCredentials(s: PageSnapshot, m: CredentialMasking): PageSnapshot {
  const mask = m.mask ?? ((v: string) => v);
  const forms = s.forms?.map((f) => ({
    ...f,
    hidden: f.hidden.map((h) => ({ name: h.name, value: !h.value ? '' : m.reveal ? cut(mask(h.value), HIDDEN_VALUE_CHARS) : CREDENTIAL_MASK })),
  }));
  const elements = s.elements.map((e) => (e.hint && e.hint.includes('=') ? { ...e, hint: maskHint(e.hint, m) } : e));
  const formsSame = !forms || forms.every((f, i) => f.hidden.every((h, j) => h.value === s.forms![i].hidden[j].value));
  const elementsSame = elements.every((e, i) => e.hint === s.elements[i].hint);
  if (formsSame && elementsSame) return s;
  return { ...s, elements, ...(forms ? { forms } : {}) };
}
