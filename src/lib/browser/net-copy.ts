/**
 * Text forms of recorded requests and console messages, for copying out of the
 * Developer tools tab. Copies hide credentials unless the user switches that off.
 */
import type { ConsoleEntry } from './console';
import { isSecretName, redactBody, redactHeader, redactUrl, type NetEntry } from './network';
import { buildHar } from '../recon/har';

export type CopyFormat = 'summary' | 'curl' | 'raw' | 'har';

const RAW_SEPARATOR = '\n\n==========\n\n';

/** Headers whose value is an address, which can carry a token in its query or fragment. */
const URL_HEADER = /^(referer|location|origin|content-location)$/i;
/** Header names outside the well-known list that still say "credential" (x-amz-security-token, x-session-id…). */
const SECRET_HEADER = /token|secret|api[-_]?key|password|credential|signature|session|(^|-)auth(-|$)/i;

/** One header value as copies and the model see it: credentials hidden, addresses with their secrets replaced. */
export function maskHeader(name: string, value: string): string {
  if (URL_HEADER.test(name)) return redactUrl(value);
  const known = redactHeader(name, value);
  if (known !== value) return known;
  return SECRET_HEADER.test(name) || isSecretName(name) ? `(redacted, ${value.length} chars)` : value;
}

function maskHeaders(h?: Record<string, string>): Record<string, string> | undefined {
  if (!h) return h;
  return Object.fromEntries(Object.entries(h).map(([k, v]) => [k, maskHeader(k, String(v))]));
}

/**
 * A copy of the entry with credentials hidden: credential headers, secrets in URLs (query, fragment,
 * user:password@) and credential fields of JSON and form bodies. Free text in a body is left as it is.
 */
export function maskEntry(e: NetEntry): NetEntry {
  return {
    ...e,
    url: redactUrl(e.url),
    redirectedTo: e.redirectedTo == null ? e.redirectedTo : redactUrl(e.redirectedTo),
    requestHeaders: maskHeaders(e.requestHeaders) ?? {},
    responseHeaders: maskHeaders(e.responseHeaders),
    postData: e.postData == null ? e.postData : redactBody(e.postData),
    responseBody: e.responseBody == null || e.responseBodyBase64 ? e.responseBody : redactBody(e.responseBody),
  };
}

const URL_IN_TEXT = /https?:\/\/[^\s"'<>)]+/g;
const BEARER_IN_TEXT = /\b(bearer\s+[\w.~+/=-]+|basic\s+[A-Za-z0-9+/=]{8,})/gi;
const PAIR_IN_TEXT = /\b([\w-]*(?:password|passwd|secret|token|api[-_]?key|authorization)[\w-]*)(["']?\s*[:=]\s*["']?)(?!\(redacted|bearer\b|basic\b)[^\s"',;&]+/gi;

/** Free text (a console message) with the credentials that can be recognised in it hidden. */
export function maskText(text: string): string {
  return text
    .replace(URL_IN_TEXT, (u) => redactUrl(u))
    .replace(BEARER_IN_TEXT, (m: string) => `${m.split(/\s+/)[0]} (redacted)`)
    .replace(PAIR_IN_TEXT, (_m, name: string, sep: string) => `${name}${sep}(redacted)`);
}

export function headerText(h?: Record<string, string>): string {
  return Object.entries(h ?? {})
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');
}

export function prettyBody(body?: string, mime?: string, base64?: boolean): string {
  if (body == null) return '';
  if (base64) return `(binary, base64 ${body.length.toLocaleString()} chars)`;
  if (mime?.includes('json') || /^\s*[{[]/.test(body)) {
    try {
      return JSON.stringify(JSON.parse(body), null, 2);
    } catch {
      /* not JSON: shown as it came */
    }
  }
  return body;
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function toCurl(e: NetEntry): string {
  const parts = [`curl ${shellQuote(e.url)}`];
  if (e.method !== 'GET') parts.push(`-X ${e.method}`);
  for (const [k, v] of Object.entries(e.requestHeaders)) {
    if (/^:/.test(k)) continue;
    parts.push(`-H ${shellQuote(`${k}: ${v}`)}`);
  }
  if (e.postData) parts.push(`--data-raw ${shellQuote(e.postData)}`);
  return parts.join(' \\\n  ');
}

/** The request as it was sent: request line, headers, then the body. */
export function requestText(e: NetEntry): string {
  const mime = e.requestHeaders['Content-Type'] ?? e.requestHeaders['content-type'];
  return `${e.method} ${e.url}\n${headerText(e.requestHeaders)}${e.postData ? `\n\n${prettyBody(e.postData, mime)}` : ''}`;
}

/** The response as it arrived: status line, headers, then the body (or why there is none). */
export function responseText(e: NetEntry): string {
  if (e.failed) return `FAILED ${e.errorText ?? ''}`.trim();
  const body = prettyBody(e.responseBody, e.mimeType, e.responseBodyBase64) || e.bodyNote || '';
  return `${`${e.status ?? '…'} ${e.statusText ?? ''}`.trim()}\n${headerText(e.responseHeaders)}\n\n${body}`;
}

export function formatBytes(n?: number): string {
  if (n == null) return '';
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

export function formatDuration(e: Pick<NetEntry, 'startedAt' | 'endedAt'>): string {
  if (e.endedAt == null) return '';
  const ms = Math.max(0, Math.round(e.endedAt - e.startedAt));
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function summaryLine(e: NetEntry): string {
  const status = e.failed ? 'FAILED' : String(e.status ?? 'pending');
  const extras = [e.failed ? e.errorText : '', formatBytes(e.encodedSize), formatDuration(e), e.actionLabel].filter(Boolean);
  return `${e.method} ${status} ${e.url}${extras.length ? ` · ${extras.join(' · ')}` : ''}`;
}

/** Text to put on the clipboard for the given requests. */
export function formatEntries(entries: NetEntry[], format: CopyFormat, opts: { mask: boolean; rawSites?: readonly string[] }): string {
  // HAR masks per request: a site the user opened up (rawRequestSites) keeps its values.
  if (format === 'har') return JSON.stringify(buildHar(entries, { rawSites: opts.rawSites ?? [], mask: opts.mask }), null, 2);
  const list = opts.mask ? entries.map(maskEntry) : entries;
  if (format === 'summary') return list.map(summaryLine).join('\n');
  if (format === 'curl') return list.map(toCurl).join('\n\n');
  return list.map((e) => `${requestText(e)}\n\n${responseText(e)}`).join(RAW_SEPARATOR);
}

/** A URL split for a narrow column: the host only when it is not the page's own. */
export function pathOf(url: string, pageHost: string): { host: string; path: string } {
  try {
    const u = new URL(url);
    if (!u.host) return { host: '', path: url };
    return { host: u.host === pageHost ? '' : u.host, path: `${u.pathname}${u.search}` };
  } catch {
    return { host: '', path: url };
  }
}

export interface ActionGroup {
  /** Undefined for requests the page made on its own. */
  label?: string;
  entries: NetEntry[];
}

/** Consecutive requests of the same AI action, in the order they were recorded. */
export function groupByAction(entries: NetEntry[]): ActionGroup[] {
  const groups: (ActionGroup & { id?: number })[] = [];
  for (const e of entries) {
    const last = groups[groups.length - 1];
    if (last && last.id === e.actionId) groups[groups.length - 1] = { ...last, entries: [...last.entries, e] };
    else groups.push({ id: e.actionId, label: e.actionLabel, entries: [e] });
  }
  return groups.map(({ label, entries: list }) => ({ label, entries: list }));
}

export function formatConsole(rows: ConsoleEntry[], opts: { mask: boolean }): string {
  const text = (v: string) => (opts.mask ? maskText(v) : v);
  return rows
    .map((r) => {
      const place = r.url ? ` (${opts.mask ? redactUrl(r.url) : r.url}${r.line ? `:${r.line}` : ''})` : '';
      return `[${r.level}] ${text(r.text)}${place}${r.actionLabel ? ` · ${r.actionLabel}` : ''}`;
    })
    .join('\n');
}
