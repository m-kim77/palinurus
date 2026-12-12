/** Text for the list_requests and get_request tools: a filtered, paged list of requests, and one request in full. */
import { formatBytes, formatDuration, requestText, responseText } from '../browser/net-copy';
import { isNoiseRequest, type NetEntry } from '../browser/network';
import { cut, entryPolicy, entryText, find, isRawAddress, joinMasked, plain, shownEntry, type MaskContext, type Masked, type ShownEntry } from '../mask';
import type { SavedRequestsMeta } from '../netruns/store';

export interface ListRequestsArgs {
  /** Part of the address. */
  query?: string;
  method?: string;
  /** A status code, "4xx", "5xx", "failed" (no response) or "error" (failed or 400 and up). */
  status?: string;
  /** api = XHR and fetch, doc = documents, all = static files too. Default: everything but static files. */
  type?: string;
  offset?: number;
  limit?: number;
}

const STATIC_TYPES = ['Image', 'Font', 'Stylesheet', 'Media', 'Script'];
const API_TYPES = ['XHR', 'Fetch', 'EventSource'];
export const LIST_DEFAULT = 30;
export const LIST_MAX = 100;
export const DETAIL_BODY_DEFAULT = 8_000;
export const DETAIL_BODY_MAX = 40_000;

function typeMatches(e: NetEntry, type: string): boolean {
  if (type === 'all') return true;
  if (type === 'api') return API_TYPES.includes(e.resourceType);
  if (type === 'doc') return e.resourceType === 'Document';
  return !STATIC_TYPES.includes(e.resourceType) && !isNoiseRequest(e.url);
}

function statusMatches(e: NetEntry, status: string): boolean {
  const code = e.status ?? 0;
  if (!status) return true;
  if (status === 'failed') return !!e.failed;
  if (status === 'error') return !!e.failed || code >= 400;
  const range = /^([1-5])xx$/.exec(status);
  if (range) return Math.floor(code / 100) === Number(range[1]);
  return String(e.status) === status;
}

/** The matching requests, newest first, each masked: the address is searched only as it may be shown. */
function shownMatches(entries: NetEntry[], args: ListRequestsArgs, ctx: MaskContext): ShownEntry[] {
  const query = (args.query ?? '').trim();
  const method = (args.method ?? '').trim().toUpperCase();
  const status = (args.status ?? '').trim().toLowerCase();
  const type = (args.type ?? '').trim().toLowerCase();
  return entries
    .filter((e) => typeMatches(e, type) && statusMatches(e, status) && (!method || e.method.toUpperCase() === method))
    .map((e) => shownEntry(e, entryPolicy(e, ctx)))
    .filter((e) => find(e.url as Masked, query))
    .sort((a, b) => b.startedAt - a.startedAt);
}

/** The requests that match, newest first (the recorded entries). */
export function filterRequests(entries: NetEntry[], args: ListRequestsArgs, ctx: MaskContext): NetEntry[] {
  const keys = new Set(shownMatches(entries, args, ctx).map((e) => e.key));
  return entries.filter((e) => keys.has(e.key)).sort((a, b) => b.startedAt - a.startedAt);
}

/** @deprecated Kept only for callers not yet on src/lib/mask; use policyFor. */
export function isRawSite(url: string, sites: string[]): boolean {
  return isRawAddress(url, sites);
}

/** "resent from [12] · note: as user B" for a resend_request entry, '' otherwise. */
export function resentWords(e: Pick<NetEntry, 'resentFrom' | 'resendNote'>): string {
  if (!e.resentFrom) return '';
  return `resent from [${e.resentFrom}]${e.resendNote ? ` · note: ${e.resendNote.replace(/\s+/g, ' ').slice(0, 200)}` : ''}`;
}

function listLine(shown: ShownEntry): Masked {
  return entryText(shown, (e) => {
    const status = e.failed ? `FAILED ${e.errorText ?? ''}`.trim() : String(e.status ?? 'pending');
    const extras = [e.resourceType, formatBytes(e.encodedSize), formatDuration(e), e.actionLabel ? `during: ${e.actionLabel}` : '', resentWords(e)].filter(Boolean);
    return `[${e.key}] ${e.method} ${status} ${e.url} · ${extras.join(' · ')}`;
  });
}

/** One page of the matching requests, one line each, with the id get_request takes. */
export function listRequestsText(entries: NetEntry[], args: ListRequestsArgs, ctx: MaskContext): string {
  const found = shownMatches(entries, args, ctx);
  if (!found.length) return 'No matching requests. The log only covers what happened while the Palinurus panel was open; try fewer filters or type "all".';
  const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
  const limit = Math.min(LIST_MAX, Math.max(1, Math.floor(Number(args.limit) || LIST_DEFAULT)));
  if (offset >= found.length) return `There are only ${found.length} matching requests; offset ${offset} is past the end.`;
  const page = found.slice(offset, offset + limit);
  const end = offset + page.length;
  const more = end < found.length ? ` Next page: offset=${end}.` : '';
  return [`Requests ${offset + 1}-${end} of ${found.length}, newest first.${more}`, ...page.map(listLine)].join('\n');
}

const bodyCutNote = (n: number, max: number) => `… (${n} chars, cut at ${max}; ask again with a larger max_body)`;

export interface RequestDetailOptions {
  /** The user's raw sites and the run's typed secrets (those are hidden always). */
  ctx: MaskContext;
  maxBody?: number;
}

/** One request in full: every header and both bodies. */
export function requestDetailText(entry: NetEntry, opts: RequestDetailOptions): string {
  const max = Math.min(DETAIL_BODY_MAX, Math.max(200, Math.floor(Number(opts.maxBody) || DETAIL_BODY_DEFAULT)));
  const policy = entryPolicy(entry, opts.ctx);
  const e = shownEntry(entry, policy);
  // Masked first, then each body cut on its own, so a long response never pushes the request out.
  const cutBodies = {
    ...e,
    postData: e.postData == null ? e.postData : cut(e.postData as Masked, max, bodyCutNote),
    responseBody: e.responseBody == null || e.responseBodyBase64 ? e.responseBody : cut(e.responseBody as Masked, max, bodyCutNote),
  } as ShownEntry;
  const timing = entryText(e, (x) => [formatBytes(x.encodedSize), formatDuration(x), x.fromCache ? 'from cache' : '', x.actionLabel ? `during: ${x.actionLabel}` : '', x.redirectedTo ? `redirected to ${x.redirectedTo}` : '', resentWords(x)].filter(Boolean).join(' · '));
  return joinMasked(
    [
      plain(policy.raw ? 'Shown unmasked: the user allowed it for this site.' : 'Cookies, tokens and passwords are hidden.'),
      joinMasked([plain(e.resourceType), timing ? joinMasked([plain(' · '), timing]) : '']),
      '',
      plain('--- Request ---'),
      entryText(cutBodies, requestText),
      '',
      plain('--- Response ---'),
      entryText(cutBodies, responseText),
    ],
    '\n',
  );
}

/** The saved sets of requests (kept from automation cases), with the id to pass as `run`. */
export function savedRunsText(runs: SavedRequestsMeta[]): string {
  if (!runs.length) return 'No saved runs. Requests are kept from automation cases when "Save requests" is on in Settings.';
  return runs
    .map((r) => `[${r.id}] ${r.suiteName ? `${r.suiteName} · ` : ''}${r.title} · ${r.status} · ${r.requestCount} requests, ${r.consoleCount} console · ${new Date(r.savedAt).toISOString().slice(0, 16)}`)
    .join('\n');
}
