/** endpoint_map: the site's endpoints, read from recorded requests only. Names are shown, never values. */
import type { NetEntry } from '../browser/network';

export interface Endpoint {
  host: string;
  method: string;
  template: string;
  count: number;
  /** Status codes seen, and "failed" for requests without an answer. */
  statuses: string[];
  query: string[];
  bodyFields: string[];
  contentType: string;
  /** A cookie or authorization header was sent with at least one of them. */
  credentials: boolean;
  exampleId: string;
}

export interface EndpointMap {
  endpoints: Endpoint[];
  staticCount: number;
}

export interface EndpointFilter {
  host?: string;
  pathPrefix?: string;
  includeStatic?: boolean;
}

export const ENDPOINTS_DEFAULT = 50;
export const ENDPOINTS_MAX = 200;
const MAX_NAMES = 30;

const STATIC_TYPES = new Set(['Image', 'Font', 'Stylesheet', 'Media', 'Script', 'Manifest']);
const STATIC_EXT = /\.(?:png|jpe?g|gif|webp|avif|svg|ico|bmp|css|js|mjs|map|woff2?|ttf|otf|eot|mp4|webm|mp3|wav)$/i;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_ID = /^[0-9a-f]{16,}$/i;
const NUMERIC = /^\d+$/;
/** Long tokens of letters and digits (slugs of words have no digits, so they stay). */
const OPAQUE = /^(?=.*\d)(?=.*[A-Za-z])[A-Za-z0-9_-]{20,}$/;

function isIdSegment(segment: string): boolean {
  let s = segment;
  try {
    s = decodeURIComponent(segment);
  } catch {
    // keep it encoded
  }
  return NUMERIC.test(s) || UUID.test(s) || HEX_ID.test(s) || OPAQUE.test(s);
}

/** The path with numeric, UUID, hash-like and long opaque segments replaced by {id}. */
export function templatePath(pathname: string): string {
  return pathname
    .split('/')
    .map((s) => (s && isIdSegment(s) ? '{id}' : s))
    .join('/');
}

function headerOf(h: Record<string, string> | undefined, name: string): string | undefined {
  const hit = Object.entries(h ?? {}).find(([k]) => k.toLowerCase() === name);
  return hit?.[1];
}

/** Names of the fields in a body: top-level JSON keys (of the first item of a list), form or multipart field names. */
export function bodyFieldNames(body: string | undefined): string[] {
  const text = (body ?? '').trim();
  if (!text) return [];
  if (/^[[{]/.test(text)) {
    try {
      const v: unknown = JSON.parse(text);
      const obj = Array.isArray(v) ? v[0] : v;
      return obj && typeof obj === 'object' ? Object.keys(obj) : [];
    } catch {
      return [];
    }
  }
  const multipart = [...text.matchAll(/content-disposition:\s*form-data;\s*name="([^"]*)"/gi)].map((m) => m[1]);
  if (multipart.length) return multipart;
  if (/^[^=&\s]+=[^&]*(?:&[^=&\s]+=[^&]*)*$/.test(text)) return [...new URLSearchParams(text).keys()];
  return [];
}

function isStatic(e: NetEntry, path: string): boolean {
  return STATIC_TYPES.has(e.resourceType) || STATIC_EXT.test(path);
}

const credentialed = (e: NetEntry) => !!(headerOf(e.requestHeaders, 'cookie') || headerOf(e.requestHeaders, 'authorization'));
const contentTypeOf = (e: NetEntry) => (headerOf(e.responseHeaders, 'content-type') ?? e.mimeType ?? '').split(';')[0].trim().toLowerCase();
const statusOf = (e: NetEntry) => (e.failed ? 'failed' : e.status != null ? String(e.status) : 'pending');

function hostMatches(host: string, filter: string): boolean {
  const f = filter.trim().toLowerCase();
  return !f || host === f || host.endsWith(`.${f}`) || host.includes(f);
}

const union = (a: readonly string[], b: readonly string[]) => [...new Set([...a, ...b])].sort().slice(0, MAX_NAMES);

function merge(prev: Endpoint | undefined, e: NetEntry, url: URL, template: string): Endpoint {
  const next: Endpoint = {
    host: url.host,
    method: e.method.toUpperCase(),
    template,
    count: 1,
    statuses: [statusOf(e)],
    query: [...new Set(url.searchParams.keys())].sort(),
    bodyFields: [...new Set(bodyFieldNames(e.postData))].sort(),
    contentType: contentTypeOf(e),
    credentials: credentialed(e),
    exampleId: e.key,
  };
  if (!prev) return next;
  return {
    ...prev,
    count: prev.count + 1,
    statuses: union(prev.statuses, next.statuses),
    query: union(prev.query, next.query),
    bodyFields: union(prev.bodyFields, next.bodyFields),
    contentType: prev.contentType || next.contentType,
    credentials: prev.credentials || next.credentials,
  };
}

/** The endpoints of the recorded requests that pass the filter, sorted by host, path and method. */
export function buildEndpointMap(entries: readonly NetEntry[], filter: EndpointFilter): EndpointMap {
  const groups = new Map<string, Endpoint>();
  let staticCount = 0;
  for (const e of entries) {
    let url: URL;
    try {
      url = new URL(e.url);
    } catch {
      continue;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
    if (filter.host && !hostMatches(url.host, filter.host)) continue;
    if (filter.pathPrefix && !url.pathname.startsWith(filter.pathPrefix)) continue;
    if (isStatic(e, url.pathname) && !filter.includeStatic) {
      staticCount++;
      continue;
    }
    const template = templatePath(url.pathname);
    const key = `${url.host} ${e.method.toUpperCase()} ${template}`;
    groups.set(key, merge(groups.get(key), e, url, template));
  }
  const endpoints = [...groups.values()].sort((a, b) => a.host.localeCompare(b.host) || a.template.localeCompare(b.template) || a.method.localeCompare(b.method));
  return { endpoints, staticCount };
}

function endpointLine(p: Endpoint): string {
  const parts = [
    `${p.count}×`,
    `status ${p.statuses.join('/')}`,
    p.query.length ? `query: ${p.query.join(', ')}` : '',
    p.bodyFields.length ? `body: ${p.bodyFields.join(', ')}` : '',
    p.contentType ? `→ ${p.contentType}` : '',
    `credentials: ${p.credentials ? 'yes' : 'no'}`,
    `e.g. [${p.exampleId}]`,
  ].filter(Boolean);
  return `${p.method} ${p.host}${p.template} · ${parts.join(' · ')}`;
}

/** One page of the map, one endpoint per line. */
export function endpointMapText(map: EndpointMap, page: { offset?: number; limit?: number }): string {
  const staticNote = map.staticCount ? ` ${map.staticCount} static file request${map.staticCount === 1 ? '' : 's'} (images, fonts, CSS, scripts) left out; include_static: true lists them.` : '';
  if (!map.endpoints.length) return `No recorded requests match.${staticNote} The log only covers what happened while the Palinurus panel was open.`;
  const offset = Math.max(0, Math.floor(Number(page.offset) || 0));
  const limit = Math.min(ENDPOINTS_MAX, Math.max(1, Math.floor(Number(page.limit) || ENDPOINTS_DEFAULT)));
  if (offset >= map.endpoints.length) return `There are only ${map.endpoints.length} endpoints; offset ${offset} is past the end.`;
  const shown = map.endpoints.slice(offset, offset + limit);
  const end = offset + shown.length;
  const more = end < map.endpoints.length ? ` Next page: offset=${end}.` : '';
  return [
    `Endpoints ${offset + 1}-${end} of ${map.endpoints.length}, from recorded requests only (this tool sends nothing). {id} stands for numeric, UUID and token-like path parts; names are shown, never values.${more}${staticNote}`,
    ...shown.map(endpointLine),
  ].join('\n');
}
