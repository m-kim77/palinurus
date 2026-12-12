/** The changes resend_request may make to a recorded request: reading them from the call, applying them, and describing them for the approval question. */
import { maskHeader } from '../browser/net-copy';
import { isSecretName } from '../browser/redact';
import { maskedUrl } from '../mask';
import { RESEND_METHODS } from '../resend/request';

export interface ResendChanges {
  method?: string;
  url?: string;
  setHeaders?: Record<string, string>;
  removeHeaders?: string[];
  body?: string;
  /** null removes the parameter. */
  setQuery?: Record<string, string | null>;
  /** Dotted path → JSON value. */
  setJson?: Record<string, unknown>;
}

export interface RequestShape {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

type Read<T> = { ok: true; changes: T } | { ok: false; error: string };
type Applied = { ok: true; request: RequestShape } | { ok: false; error: string };

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const MAX_PATH_DEPTH = 20;
const SHOWN_VALUE_CHARS = 80;

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function readHeaders(v: unknown): Read<Record<string, string> | undefined> {
  if (v == null) return { ok: true, changes: undefined };
  if (!isPlainObject(v)) return { ok: false, error: 'set_headers must be an object of header name → value, e.g. {"X-User": "2"}.' };
  for (const [name, value] of Object.entries(v)) {
    if (!HEADER_NAME.test(name)) return { ok: false, error: `"${name}" is not a valid header name.` };
    if (typeof value !== 'string') return { ok: false, error: `The value of header ${name} must be a string.` };
    if (/[\r\n\0]/.test(value)) return { ok: false, error: `The value of header ${name} holds a line break, which cannot be sent.` };
  }
  return { ok: true, changes: v as Record<string, string> };
}

function readQuery(v: unknown): Read<Record<string, string | null> | undefined> {
  if (v == null) return { ok: true, changes: undefined };
  if (!isPlainObject(v) || Object.values(v).some((x) => x !== null && typeof x !== 'string')) {
    return { ok: false, error: 'set_query must be an object of parameter name → string value, or null to remove it, e.g. {"id": "2", "debug": null}.' };
  }
  return { ok: true, changes: v as Record<string, string | null> };
}

function readRemove(v: unknown): Read<string[] | undefined> {
  if (v == null) return { ok: true, changes: undefined };
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) return { ok: false, error: 'remove_headers must be an array of header names, e.g. ["Cookie"].' };
  return { ok: true, changes: v as string[] };
}

/** The changes asked for in a resend_request call, or why they cannot be read. */
export function readResendChanges(args: Record<string, unknown>): Read<ResendChanges> {
  const headers = readHeaders(args.set_headers);
  if (!headers.ok) return headers;
  const remove = readRemove(args.remove_headers);
  if (!remove.ok) return remove;
  const query = readQuery(args.set_query);
  if (!query.ok) return query;
  if (args.set_json != null && !isPlainObject(args.set_json)) return { ok: false, error: 'set_json must be an object of dotted path → JSON value, e.g. {"user.id": 2}.' };
  if (args.body != null && typeof args.body !== 'string') return { ok: false, error: 'body must be a string (the whole new body).' };
  if (args.url != null && typeof args.url !== 'string') return { ok: false, error: 'url must be a string.' };
  if (args.method != null && typeof args.method !== 'string') return { ok: false, error: 'method must be a string such as "GET" or "POST".' };
  const changes: ResendChanges = {
    ...(args.method != null ? { method: String(args.method).trim().toUpperCase() } : {}),
    ...(args.url != null ? { url: String(args.url).trim() } : {}),
    ...(headers.changes ? { setHeaders: headers.changes } : {}),
    ...(remove.changes ? { removeHeaders: remove.changes } : {}),
    ...(args.body != null ? { body: String(args.body) } : {}),
    ...(query.changes ? { setQuery: query.changes } : {}),
    ...(args.set_json != null ? { setJson: args.set_json as Record<string, unknown> } : {}),
  };
  return { ok: true, changes };
}

/** A copy of `root` with the value at the dotted `path` set; missing objects on the way are made. */
export function setJsonPath(root: unknown, path: string, value: unknown): unknown {
  const keys = path.split('.').filter((k) => k !== '');
  if (!keys.length || keys.length > MAX_PATH_DEPTH) throw new Error(`"${path}" is not a usable path (dotted keys, at most ${MAX_PATH_DEPTH} deep).`);
  const put = (node: unknown, rest: string[]): unknown => {
    const [key, ...tail] = rest;
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') throw new Error(`"${key}" cannot be used in a path.`);
    const child = (container: unknown) => (tail.length ? put(container, tail) : value);
    if (Array.isArray(node) && /^\d+$/.test(key)) {
      const i = Number(key);
      // At most one past the end: a huge index would make a body of millions of nulls.
      if (i > node.length) throw new Error(`Index ${key} in "${path}" is past the end of a list of ${node.length}; use at most ${node.length} to add one.`);
      const copy = [...node];
      copy[i] = child(node[i]);
      return copy;
    }
    const obj = isPlainObject(node) ? node : {};
    return { ...obj, [key]: child(obj[key]) };
  };
  return put(root, keys);
}

function applyJson(body: string | undefined, setJson: Record<string, unknown>): { ok: true; body: string } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body ?? '');
  } catch {
    return { ok: false, error: 'set_json needs a JSON body, and this body is not JSON. Replace it with body instead.' };
  }
  try {
    const next = Object.entries(setJson).reduce((acc, [path, value]) => setJsonPath(acc, path, value), parsed);
    return { ok: true, body: JSON.stringify(next) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

function applyUrl(url: string, changes: ResendChanges): { ok: true; url: string } | { ok: false; error: string } {
  let u: URL;
  try {
    u = new URL(changes.url ?? url);
  } catch {
    return { ok: false, error: `The address "${(changes.url ?? url).slice(0, 200)}" cannot be read: give a full address starting with https://.` };
  }
  for (const [name, value] of Object.entries(changes.setQuery ?? {})) {
    if (value === null) u.searchParams.delete(name);
    else u.searchParams.set(name, value);
  }
  return { ok: true, url: u.href };
}

function applyHeaders(headers: Record<string, string>, changes: ResendChanges): Record<string, string> {
  const gone = new Set([...(changes.removeHeaders ?? []), ...Object.keys(changes.setHeaders ?? {})].map((n) => n.toLowerCase()));
  const kept = Object.entries(headers).filter(([name]) => !gone.has(name.toLowerCase()));
  return Object.fromEntries([...kept, ...Object.entries(changes.setHeaders ?? {})]);
}

/** The request with the changes applied (body before set_json, url before set_query), or why it cannot be built. */
export function applyChanges(orig: RequestShape, changes: ResendChanges): Applied {
  const method = changes.method ?? orig.method.toUpperCase();
  if (!RESEND_METHODS.includes(method)) return { ok: false, error: `The method ${method} cannot be sent; use one of ${RESEND_METHODS.join(', ')}.` };
  const url = applyUrl(orig.url, changes);
  if (!url.ok) return url;
  const replaced = changes.body ?? orig.body;
  const json = changes.setJson ? applyJson(replaced, changes.setJson) : undefined;
  if (json && !json.ok) return json;
  const body = json ? json.body : replaced;
  return {
    ok: true,
    request: { method, url: changes.url || changes.setQuery ? url.url : orig.url, headers: applyHeaders(orig.headers, changes), ...(body != null ? { body } : {}) },
  };
}

const short = (v: string) => (v.length > SHOWN_VALUE_CHARS ? `${v.slice(0, SHOWN_VALUE_CHARS)}…` : v);
const secretPath = (path: string) => path.split('.').some((k) => isSecretName(k));

/** One line per change, secrets masked: for the approval question and the result. */
export function describeChanges(changes: ResendChanges): string[] {
  const lines = [
    ...(changes.method ? [`method → ${changes.method}`] : []),
    ...(changes.url ? [`url → ${short(maskedUrl(changes.url))}`] : []),
    ...Object.entries(changes.setQuery ?? {}).map(([k, v]) => (v === null ? `remove query ${k}` : `query ${k}=${isSecretName(k) ? '(redacted)' : short(v)}`)),
    ...Object.entries(changes.setHeaders ?? {}).map(([k, v]) => `set header ${k}: ${short(maskHeader(k, v))}`),
    ...(changes.removeHeaders ?? []).map((k) => `remove header ${k}`),
    ...(changes.body != null ? [`body replaced (${changes.body.length} chars)`] : []),
    ...Object.entries(changes.setJson ?? {}).map(([k, v]) => `json ${k} = ${secretPath(k) ? '(redacted)' : short(JSON.stringify(v) ?? 'undefined')}`),
  ];
  return lines.length ? lines : ['no changes (sent as recorded)'];
}
