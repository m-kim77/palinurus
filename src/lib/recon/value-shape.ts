/**
 * What a hidden value looks like, without showing it: a JWT, hex or base64 of some length, JSON
 * with some keys. A JWT is summarised by its header, the NAMES of its claims and its dates; claim
 * values and the signature are never part of the summary.
 */

/** Shorter strings are called text: a short id is not worth naming hex or base64. */
const MIN_ENCODED_CHARS = 16;
/** JSON keys named in a description at most. */
const MAX_KEYS_NAMED = 12;
/** The decoded JWT header is shown up to this length. */
const MAX_HEADER_CHARS = 200;
const JWT_SHAPE = /^[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]*$/;
const HEX = /^[0-9a-f]+$/i;
const BASE64 = /^[A-Za-z0-9+/_-]+={0,2}$/;
/** Claims whose value is a time, shown as dates. */
const DATE_CLAIMS = ['exp', 'iat', 'nbf'];

type JsonObject = Record<string, unknown>;

function decodeSegment(segment: string): JsonObject | undefined {
  try {
    const b64 = segment.replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const bytes = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as JsonObject) : undefined;
  } catch {
    return undefined;
  }
}

interface Jwt {
  header: JsonObject;
  payload: JsonObject;
}

function parseJwt(value: string): Jwt | undefined {
  const v = value.trim().replace(/^bearer\s+/i, '');
  if (!JWT_SHAPE.test(v)) return undefined;
  const [h, p] = v.split('.');
  const header = decodeSegment(h);
  const payload = decodeSegment(p);
  return header && payload && typeof header.alg === 'string' ? { header, payload } : undefined;
}

export function isJwt(value: string): boolean {
  return parseJwt(value) !== undefined;
}

function jsonShape(value: string): string | undefined {
  const text = value.trim();
  if (!/^[[{]/.test(text)) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed)) return `JSON list of ${parsed.length}`;
    if (parsed && typeof parsed === 'object') {
      const keys = Object.keys(parsed);
      const named = keys.slice(0, MAX_KEYS_NAMED).join(', ');
      return keys.length ? `JSON with keys ${named}${keys.length > MAX_KEYS_NAMED ? `, … (${keys.length})` : ''}` : 'JSON object, empty';
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** A short description of what the value looks like: "JWT", "hex of 40 chars", "JSON with keys a, b". */
export function describeShape(value: string): string {
  if (!value) return 'empty';
  if (isJwt(value)) return 'JWT';
  const json = jsonShape(value);
  if (json) return json;
  if (/^-?\d+(\.\d+)?$/.test(value)) return 'number';
  if (value.length >= MIN_ENCODED_CHARS && HEX.test(value)) return `hex of ${value.length} chars`;
  // Base64 needs a mix of character classes: a long plain word is not base64.
  if (value.length >= MIN_ENCODED_CHARS && BASE64.test(value) && /[0-9+/=_-]/.test(value) && /[a-z]/.test(value) && /[A-Z]/.test(value)) return `base64 of ${value.length} chars`;
  return `text of ${value.length} chars`;
}

function claimDate(v: unknown): string | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
  const d = new Date(v * 1000);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/** For a JWT: its header, the names of its claims and its dates. Undefined for anything else. */
export function jwtSummary(value: string): string | undefined {
  const jwt = parseJwt(value);
  if (!jwt) return undefined;
  const header = JSON.stringify(jwt.header);
  const names = Object.keys(jwt.payload);
  const dates = DATE_CLAIMS.flatMap((c) => {
    const d = claimDate(jwt.payload[c]);
    return d ? [`${c} ${d}`] : [];
  });
  return [
    `header ${header.length > MAX_HEADER_CHARS ? `${header.slice(0, MAX_HEADER_CHARS)}…` : header}`,
    `claims: ${names.join(', ') || '(none)'}`,
    ...dates,
  ].join('; ');
}
