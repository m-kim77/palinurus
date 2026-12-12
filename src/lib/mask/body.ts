/**
 * Request and response bodies with their credentials hidden: JSON (nested, and JSON inside JSON
 * strings), escaped JSON inside other text, URL-encoded and multipart forms, base64 of text, and
 * any free text; values that a credential field held are hidden wherever they appear again.
 */
import { isSecretName, redactBody, secretValuesInJson } from '../browser/redact';

export const REDACTED = '(redacted)';
/** Shortest held value worth hiding elsewhere: shorter ones would blank ordinary words. */
/** A value shorter than this is not hidden where it appears again: it would hide ordinary words. */
export const MIN_ECHO = 4;
/** Base64 shorter than this is too short to carry a credential worth decoding for. */
const MIN_BASE64 = 16;
/** Share of printable characters a decoded base64 body needs to count as text. */
const PRINTABLE_SHARE = 0.9;
const MAX_DEPTH = 4;

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

function parseJson(text: string): Json | undefined {
  const t = text.trim();
  if (!/^[[{]/.test(t)) return undefined;
  try {
    return JSON.parse(t) as Json;
  } catch {
    return undefined;
  }
}

/** A JSON value with credential fields replaced, also inside strings that are JSON themselves. */
function walk(v: Json, depth: number): Json {
  if (Array.isArray(v)) return v.map((x) => walk(x, depth));
  if (typeof v === 'string') {
    const inner = depth < MAX_DEPTH ? parseJson(v) : undefined;
    return inner !== undefined && typeof inner === 'object' && inner !== null ? JSON.stringify(walk(inner, depth + 1)) : v;
  }
  if (!v || typeof v !== 'object') return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, isSecretName(k) && x != null && typeof x !== 'object' ? REDACTED : walk(x, depth)]));
}

/** Values held by credential fields of a JSON body (nested JSON strings included) and of a form body. */
export function heldSecrets(text: string): string[] {
  const out = new Set<string>(secretValuesInJson(text).filter((v) => v.length >= MIN_ECHO));
  const collect = (v: Json, depth: number): void => {
    if (Array.isArray(v)) return v.forEach((x) => collect(x, depth));
    if (typeof v === 'string') {
      const inner = depth < MAX_DEPTH ? parseJson(v) : undefined;
      if (inner !== undefined) collect(inner, depth + 1);
      return;
    }
    if (!v || typeof v !== 'object') return;
    for (const [k, x] of Object.entries(v)) {
      if (isSecretName(k) && (typeof x === 'string' || typeof x === 'number') && String(x).length >= MIN_ECHO) out.add(String(x));
      else collect(x, depth);
    }
  };
  const parsed = parseJson(text);
  if (parsed !== undefined) collect(parsed, 0);
  for (const m of text.matchAll(/(?:^|[&?\s])([^=&\s]+)=([^&\s]+)/g)) {
    const value = safeDecode(m[2]);
    if (isSecretName(safeDecode(m[1])) && value.length >= MIN_ECHO) out.add(value).add(m[2]);
  }
  return [...out];
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
}

/** `\"name\":\"value\"` of JSON written inside another string. */
const ESCAPED_PAIR = /(?<!\\)(\\+")([\w$.-]{1,64})\\+"(\s*:\s*)\\+"((?:[^"\\]|\\(?!"))*)\\+"/g;

function maskEscapedJson(text: string): string {
  return text.replace(ESCAPED_PAIR, (whole, q: string, name: string, sep: string) => (isSecretName(name) ? `${q}${name}${q}${sep}${q}${REDACTED}${q}` : whole));
}

/** A URL-encoded form, also with spaces, line breaks or characters redactBody's strict check refuses. */
function maskLooseForm(text: string): string {
  if (!/^[^=&\s]+=[^&]*(&[^=&\s]+=[^&]*)+\s*$/.test(text.trim())) return text;
  return text
    .split('&')
    .map((pair) => {
      const i = pair.indexOf('=');
      return i > 0 && isSecretName(safeDecode(pair.slice(0, i).trim())) ? `${pair.slice(0, i)}=${REDACTED}` : pair;
    })
    .join('&');
}

function decodeBase64Text(text: string): string | undefined {
  const t = text.trim();
  if (t.length < MIN_BASE64 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(t)) return undefined;
  try {
    const bytes = Uint8Array.from(atob(t.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const printable = [...decoded].filter((c) => c >= ' ' || c === '\n' || c === '\r' || c === '\t').length;
    return decoded.length && printable / decoded.length >= PRINTABLE_SHARE ? decoded : undefined;
  } catch {
    return undefined;
  }
}

/** Structural masking of a body (fields named like credentials); free-text passes come after it in `shown`. */
export function maskBodyStructure(body: string, depth = 0): string {
  const decoded = depth < 2 ? decodeBase64Text(body) : undefined;
  if (decoded !== undefined) {
    const masked = maskBodyStructure(decoded, depth + 1);
    return masked === decoded ? body : `(base64 of text, decoded with credentials hidden) ${masked}`;
  }
  const parsed = parseJson(body);
  if (parsed !== undefined && typeof parsed === 'object' && parsed !== null) {
    const out = JSON.stringify(walk(parsed, 0));
    return out === JSON.stringify(parsed) ? body : out;
  }
  return maskEscapedJson(maskLooseForm(redactBody(body)));
}

/** Every held value replaced wherever it appears, longest first so a value inside another goes too. */
export function hideValues(text: string, values: readonly string[]): string {
  return [...new Set(values)]
    .filter((v) => v.length >= MIN_ECHO)
    .sort((a, b) => b.length - a.length)
    .reduce((acc, v) => acc.split(v).join(REDACTED), text);
}
