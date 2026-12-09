// web_search: search via configured API (SearXNG / Brave) or Google in a background tab,
// with rate limiting, in-memory result caching, and SSRF-safe page reading.
import {
  braveUrl,
  ENGINE_LABEL,
  googleUrl,
  parseBrave,
  parseSearxngHtml,
  parseSearxngJson,
  searxngUrl,
  type EngineId,
  type Region,
  type SearchResult,
} from './engines';
import { ANSI, assertPublic, fetchPage, isAllowedHost, isPrivateIp, normalizeUrl, parseHtml, WebError, type FetchedPage } from './fetch';
import { knownProxy, netWatchAvailable, proxyAddress, resolvesPrivate, waitForRecord, watchNetwork } from './netwatch';
import { extractReadable } from './readable';
import { searchInTab } from './tab';

export type EngineSetting = 'auto' | EngineId;
export type RegionSetting = 'auto' | Region;

export interface WebOptions {
  engine?: EngineSetting;
  region?: RegionSetting;
  searxngUrl?: string;
  braveKey?: string;
  /** Results given to the model (default 5). */
  results?: number;
  /** Sites never shown or read, one domain per entry ("example.com" also covers its subdomains). */
  blocked?: string[];
  /** May search Google in a background tab when no API is configured or API fails (default true). */
  useTabs?: boolean;
  /** Google's address (default https://www.google.com); tests point it at a local page. */
  googleUrl?: string;
  /** Local or intranet hosts the user lets web_search read anyway (an internal wiki). */
  allowHosts?: string[];
  /** Override minimum interval between non-cached searches (ms); default 1200ms. */
  minIntervalMs?: number;
  signal?: AbortSignal;
}

export interface SearchOutcome {
  query: string;
  engine: EngineId;
  region: Region;
  results: SearchResult[];
  /** Engines tried before the one that answered, with why they did not. */
  skipped: { engine: EngineId; reason: string }[];
  /** Results hidden by the blocked-sites list. */
  hidden: number;
  /** True when served from the in-memory query cache. */
  cached?: boolean;
}

const ENGINE_TIMEOUT_MS = 9000;
const TAB_TIMEOUT_MS = 15000;
const DEFAULT_MIN_INTERVAL_MS = 1200;
const SEARCH_CACHE_MS = 5 * 60 * 1000;
const SEARCH_CACHE_MAX = 30;
/**
 * An engine that blocked us (CAPTCHA / 429) is held for 2 minutes, doubling while it keeps
 * blocking, up to 30 minutes, so we don't hammer a bot-checked endpoint.
 */
const HOLD_MS = 2 * 60 * 1000;
const MAX_HOLD_MS = 30 * 60 * 1000;
const failures = new Map<EngineId, { at: number; count: number; kind: 'blocked' | 'transient' }>();
const searchCache = new Map<string, { outcome: SearchOutcome; at: number }>();
let nextSearchAt = 0;

function heldUntil(engine: EngineId): number {
  const f = failures.get(engine);
  return f ? f.at + Math.min(MAX_HOLD_MS, HOLD_MS * 2 ** (f.count - 1)) : 0;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(new WebError('Cancelled.', 'aborted'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new WebError('Cancelled.', 'aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function resolveRegion(setting: RegionSetting | undefined, query: string): Region {
  if (setting && setting !== 'auto') return setting;
  if (/[가-힣]/.test(query)) return 'kr';
  if (/[぀-ヿ]/.test(query)) return 'jp';
  return 'global';
}

export function normalizeDomain(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, '')
    .replace(/^\*\./, '')
    .replace(/^www\./, '')
    .replace(/[/:?#].*$/, '');
}

export function isBlockedHost(hostname: string, blocked: string[] | undefined): boolean {
  if (!blocked?.length) return false;
  const h = hostname.toLowerCase().replace(/^www\./, '');
  return blocked.some((d) => {
    const n = normalizeDomain(d);
    return !!n && (h === n || h.endsWith('.' + n));
  });
}

/**
 * Engines to try in order:
 * - Explicit engine ('searxng' | 'brave' | 'google') goes first.
 * - Configured APIs (SearXNG, Brave) go before background tab search in 'auto'.
 * - Background tab search (Google) runs when useTabs !== false.
 */
export function engineOrder(setting: EngineSetting | undefined, opts: Pick<WebOptions, 'searxngUrl' | 'braveKey' | 'useTabs'>): EngineId[] {
  const allowTabs = opts.useTabs !== false;
  const chosen: EngineId[] = !setting || setting === 'auto' ? [] : setting === 'google' && !allowTabs ? [] : [setting];
  const configured: EngineId[] = [...(opts.searxngUrl ? (['searxng'] as const) : []), ...(opts.braveKey ? (['brave'] as const) : [])];
  const fallback: EngineId[] = allowTabs ? ['google'] : [];
  return [...new Set([...chosen, ...configured, ...fallback])];
}

function reasonOf(e: unknown): string {
  if (e instanceof WebError) {
    if (e.kind === 'blocked') return e.message || 'blocked automated searches (bot check)';
    if (e.kind === 'timeout') return 'timed out';
    if (e.kind === 'http') return e.status ? `HTTP ${e.status}` : e.message;
    return e.message;
  }
  return (e as Error)?.message ?? String(e);
}

function checkStatus(page: FetchedPage) {
  if (page.status === 429 || page.status === 403 || page.status === 202) throw new WebError(`HTTP ${page.status}`, 'blocked', page.status);
  if (page.status >= 400) throw new WebError(`HTTP ${page.status}`, 'http', page.status);
}

async function getJson(url: string, opts: WebOptions, headers?: Record<string, string>): Promise<any> {
  const page = await fetchPage(url, { signal: opts.signal, timeoutMs: ENGINE_TIMEOUT_MS, accept: 'application/json', headers });
  checkStatus(page);
  try {
    return JSON.parse(page.text);
  } catch {
    throw new WebError(`Expected JSON from ${new URL(url).host}.`, 'http', page.status);
  }
}

async function runEngine(engine: EngineId, query: string, region: Region, want: number, opts: WebOptions): Promise<SearchResult[]> {
  switch (engine) {
    case 'google':
      if (opts.useTabs === false) {
        throw new WebError('Google background tab search is turned off in Settings.', 'unsupported');
      }
      return searchInTab(googleUrl(query, region, opts.googleUrl), { signal: opts.signal, timeoutMs: TAB_TIMEOUT_MS });
    case 'searxng': {
      if (!opts.searxngUrl) throw new WebError('No SearXNG address is set in Settings.', 'unsupported');
      try {
        return parseSearxngJson(await getJson(searxngUrl(opts.searxngUrl, query, region, true), opts));
      } catch (e) {
        if (e instanceof WebError && (e.kind === 'aborted' || e.kind === 'timeout' || e.kind === 'network')) throw e;
        const page = await fetchPage(searxngUrl(opts.searxngUrl, query, region, false), { signal: opts.signal, timeoutMs: ENGINE_TIMEOUT_MS });
        checkStatus(page);
        return parseSearxngHtml(parseHtml(page.text), page.url);
      }
    }
    case 'brave': {
      if (!opts.braveKey) throw new WebError('No Brave Search API key is set in Settings.', 'unsupported');
      return parseBrave(await getJson(braveUrl(query, region, want * 2), opts, { 'X-Subscription-Token': opts.braveKey }));
    }
  }
}

function dedupeKey(url: string) {
  try {
    const u = new URL(url);
    return `${u.hostname.replace(/^www\./, '')}${u.pathname.replace(/\/+$/, '')}${u.search}`;
  } catch {
    return url;
  }
}

function cacheKeyFor(q: string, region: Region, want: number, order: EngineId[], opts: WebOptions): string {
  const blocked = (opts.blocked ?? []).map(normalizeDomain).filter(Boolean).sort().join(',');
  return JSON.stringify([q.toLowerCase(), region, want, order, opts.searxngUrl ?? '', !!opts.braveKey, opts.googleUrl ?? '', blocked]);
}

function rememberSearch(key: string, outcome: SearchOutcome) {
  searchCache.delete(key);
  searchCache.set(key, {
    outcome: {
      ...outcome,
      results: outcome.results.map((r) => ({ ...r })),
      skipped: outcome.skipped.map((s) => ({ ...s })),
    },
    at: Date.now(),
  });
  while (searchCache.size > SEARCH_CACHE_MAX) searchCache.delete(searchCache.keys().next().value!);
}

export async function webSearch(query: string, opts: WebOptions = {}): Promise<SearchOutcome> {
  if (opts.signal?.aborted) throw new WebError('Cancelled.', 'aborted');
  const q = query.trim();
  const want = Math.min(10, Math.max(1, opts.results ?? 5));
  const region = resolveRegion(opts.region, q);
  if (opts.engine === 'google' && opts.useTabs === false) {
    throw new WebError(
      'Google search requires background tabs, which are turned off in Settings. Enable "Allow Google search in a background tab" or choose SearXNG / Brave Search API.',
      'unsupported',
    );
  }
  const order = engineOrder(opts.engine, opts);
  if (!order.length) {
    throw new WebError('No search engine is available: enable background tab search or configure SearXNG / Brave Search API in Settings.', 'unsupported');
  }

  const key = cacheKeyFor(q, region, want, order, opts);
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.at < SEARCH_CACHE_MS) {
    return {
      ...hit.outcome,
      query: q,
      results: hit.outcome.results.map((r) => ({ ...r })),
      skipped: hit.outcome.skipped.map((s) => ({ ...s })),
      cached: true,
    };
  }

  // Reserve a rate-limit slot atomically before awaiting so concurrent searches serialize cleanly.
  const minInterval = opts.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
  if (minInterval > 0) {
    const now0 = Date.now();
    // Guard against backward system clock jumps.
    if (nextSearchAt - now0 > minInterval * 10) nextSearchAt = now0;
    const slot = Math.max(now0, nextSearchAt);
    nextSearchAt = slot + minInterval;
    const wait = slot - now0;
    if (wait > 0) await sleepAbortable(wait, opts.signal);
  }

  const skipped: SearchOutcome['skipped'] = [];
  const now = Date.now();
  const fresh = order.filter((e) => now >= heldUntil(e));
  const held = order.filter((e) => !fresh.includes(e));
  for (const e of held) skipped.push({ engine: e, reason: 'skipped: it showed a bot check a moment ago' });

  const hiddenWhenEmpty = new Set<string>();
  const finish = (engine: EngineId, list: SearchResult[]): SearchOutcome & { hiddenKeys: string[] } => {
    const hiddenKeys: string[] = [];
    const seen = new Set<string>();
    const results: SearchResult[] = [];
    for (const r of list) {
      let host = '';
      try {
        host = new URL(r.url).hostname;
      } catch {
        continue;
      }
      if (isBlockedHost(host, opts.blocked)) {
        if (!hiddenKeys.includes(dedupeKey(r.url))) hiddenKeys.push(dedupeKey(r.url));
        continue;
      }
      const k = dedupeKey(r.url);
      if (seen.has(k)) continue;
      seen.add(k);
      results.push(r);
      if (results.length >= want) break;
    }
    return { query: q, engine, region, results, skipped, hidden: hiddenKeys.length, hiddenKeys };
  };

  const note = (engine: EngineId, reason: string) => {
    const i = skipped.findIndex((s) => s.engine === engine);
    if (i >= 0) skipped.splice(i, 1);
    skipped.push({ engine, reason });
  };

  // Do not hammer an engine currently held due to a bot check/CAPTCHA; transient holds may still be retried if nothing else is fresh.
  const retryableHeld = held.filter((e) => failures.get(e)?.kind !== 'blocked');
  let answered: EngineId | undefined;
  for (const engine of [...fresh, ...retryableHeld]) {
    if (opts.signal?.aborted) throw new WebError('Cancelled.', 'aborted');
    try {
      const list = await runEngine(engine, q, region, want, opts);
      failures.delete(engine);
      const i = skipped.findIndex((s) => s.engine === engine);
      if (i >= 0) skipped.splice(i, 1);
      const out = finish(engine, list);
      if (out.results.length) {
        const cleanOut: SearchOutcome = { query: out.query, engine: out.engine, region: out.region, results: out.results, skipped: out.skipped, hidden: out.hidden };
        // Only cache clean answers (not degraded fallbacks after a higher-priority engine errored).
        if (!cleanOut.skipped.length) rememberSearch(key, cleanOut);
        return cleanOut;
      }
      answered ??= engine;
      for (const k of out.hiddenKeys) hiddenWhenEmpty.add(k);
      note(engine, list.length ? 'all results were on blocked sites' : 'no results');
    } catch (e) {
      if (e instanceof WebError && e.kind === 'aborted') throw e;
      if (e instanceof WebError && (e.kind === 'blocked' || e.kind === 'timeout' || e.kind === 'network')) {
        failures.set(engine, {
          at: Date.now(),
          count: (failures.get(engine)?.count ?? 0) + 1,
          kind: e.kind === 'blocked' ? 'blocked' : 'transient',
        });
      }
      note(engine, reasonOf(e));
    }
  }

  if (answered) {
    const emptyOut = finish(answered, []);
    return { query: emptyOut.query, engine: emptyOut.engine, region: emptyOut.region, results: [], skipped: emptyOut.skipped, hidden: hiddenWhenEmpty.size };
  }
  throw new WebError(`Web search failed: ${skipped.map((s) => `${ENGINE_LABEL[s.engine]} ${s.reason}`).join('; ')}.`, 'network');
}

/** For tests: clear recent engine holds, query cache, and rate-limit timestamp. */
export function resetEngineHolds() {
  failures.clear();
  searchCache.clear();
  nextSearchAt = 0;
}

// ---- Reading a page (SSRF / DNS-rebinding protected via netwatch) ----

export interface ReadPage {
  url: string;
  title: string;
  text: string;
  /** What the page was (html, text, json…), for the result line. */
  kind: string;
  /** The download stopped at the size limit. */
  truncated: boolean;
}

const PAGE_TIMEOUT_MS = 15000;
interface Cached {
  page: ReadPage;
  at: number;
  hops: string[];
  allowedHops: string[];
}
const pageCache = new Map<string, Cached>();
const CACHE_MS = 10 * 60 * 1000;

function remember(key: string, page: ReadPage, via: Pick<Cached, 'hops' | 'allowedHops'>) {
  pageCache.delete(key);
  pageCache.set(key, { page, at: Date.now(), ...via });
  while (pageCache.size > 12) pageCache.delete(pageCache.keys().next().value!);
}

const MAX_REDIRECTS = 6;

function stillAllowed(hit: Cached, opts: Pick<WebOptions, 'blocked' | 'allowHosts'>): boolean {
  try {
    for (const h of hit.hops) {
      const u = new URL(h);
      assertPublic(u, opts.allowHosts);
      if (isBlockedHost(u.hostname, opts.blocked)) return false;
    }
  } catch {
    return false;
  }
  return hit.allowedHops.every((h) => isAllowedHost(new URL(h), opts.allowHosts));
}

async function fetchPublic(
  start: URL,
  opts: Pick<WebOptions, 'signal' | 'blocked' | 'allowHosts'>,
  via: Pick<Cached, 'hops' | 'allowedHops'> = { hops: [], allowedHops: [] },
): Promise<FetchedPage & { finalUrl: URL }> {
  const watch = netWatchAvailable();
  const refused = (u: URL) => new WebError(`Could not connect to ${u.host}.`, 'network');
  const checkName = async (u: URL) => {
    if (/^[\d.]+$|^\[.*\]$/.test(u.hostname)) return;
    if ((await resolvesPrivate(u.hostname, opts.signal)) !== false) throw refused(u);
  };
  let url = start;
  for (let hop = 0; ; hop++) {
    assertPublic(url, opts.allowHosts);
    if (isBlockedHost(url.hostname, opts.blocked)) {
      throw new WebError(hop ? `The page redirected to ${url.hostname}, which is on the blocked sites list in Settings.` : `${url.hostname} is on the blocked sites list in Settings.`, 'unsupported');
    }
    const allowed = isAllowedHost(url, opts.allowHosts);
    via.hops.push(url.href);
    if (allowed) via.allowedHops.push(url.href);
    if (!watch) {
      const res = await fetchPage(url.href, { signal: opts.signal, timeoutMs: PAGE_TIMEOUT_MS });
      const final = normalizeUrl(res.url);
      assertPublic(final, opts.allowHosts);
      if (isBlockedHost(final.hostname, opts.blocked)) throw new WebError(`The page redirected to ${final.hostname}, which is on the blocked sites list in Settings.`, 'unsupported');
      via.hops.push(final.href);
      if (isAllowedHost(final, opts.allowHosts)) via.allowedHops.push(final.href);
      return { ...res, finalUrl: final };
    }
    if (!allowed && knownProxy()) await checkName(url);
    const mark = watchNetwork();
    const res = await fetchPage(url.href, { signal: opts.signal, timeoutMs: PAGE_TIMEOUT_MS, redirect: 'manual' });
    const rec = await waitForRecord(url.href, mark);
    const ip = rec && rec.kind !== 'error' ? rec.ip : undefined;
    const internalRedirect = res.type === 'opaqueredirect' && rec?.kind === 'redirect' && !ip;
    if (!ip && !allowed && !internalRedirect) throw refused(url);
    if (ip && isPrivateIp(ip) && !allowed) {
      let proxy = await proxyAddress(opts.signal);
      if (ip !== proxy) proxy = await proxyAddress(opts.signal, true);
      if (!proxy) throw refused(url);
      await checkName(url);
    }
    if (res.type === 'opaqueredirect') {
      if (hop >= MAX_REDIRECTS) throw new WebError(`Too many redirects from ${start.host}.`, 'http');
      if (rec?.kind !== 'redirect') throw new WebError(`${url.host} redirected, but the new address could not be read.`, 'http');
      url = normalizeUrl(rec.redirectUrl);
      continue;
    }
    return { ...res, finalUrl: url };
  }
}

function mimeOf(contentType: string): string {
  const m = contentType.split(';')[0].trim().toLowerCase();
  return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(m) ? m : '';
}

function toPage(res: FetchedPage & { finalUrl: URL }): { page: ReadPage; follow?: string } {
  const final = res.finalUrl;
  if (res.status >= 400) {
    const hint = res.status === 403 || res.status === 429 || res.status === 503 ? ' The site may block automated reading; use navigate to open it in the tab instead.' : '';
    throw new WebError(`HTTP ${res.status} from ${final.host}.${hint}`, res.status === 403 || res.status === 429 ? 'blocked' : 'http', res.status);
  }
  const type = mimeOf(res.contentType);
  if (/pdf/.test(type) || res.binary === 'pdf') {
    throw new WebError('This is a PDF, which web_search cannot read as text. Use navigate to open it in the tab.', 'unsupported');
  }
  if (res.binary || /^(image|audio|video|font)\/|octet-stream|zip|compressed|msword|ms-excel|ms-powerpoint|officedocument|hwp|x-tar|msdownload|x-rar|x-7z/.test(type)) {
    throw new WebError(`This address is a ${type || 'binary'} file (PDF, document, archive or media), not a web page.`, 'unsupported');
  }
  if (/json/.test(type)) {
    let text = res.text;
    try {
      text = JSON.stringify(JSON.parse(res.text), null, 1);
    } catch {
      // keep as is
    }
    return { page: { url: final.href, title: '', text, kind: 'JSON', truncated: res.truncated } };
  }
  if (/html|xml/.test(type) || (!type && /^\s*</.test(res.text))) {
    const r = extractReadable(parseHtml(res.text), final.href);
    return { page: { url: final.href, title: r.title, text: r.text, kind: 'HTML', truncated: res.truncated }, follow: r.follow };
  }
  return { page: { url: final.href, title: '', text: res.text.replace(ANSI, '').trim(), kind: type || 'text', truncated: res.truncated } };
}

export async function readPage(input: string, opts: Pick<WebOptions, 'signal' | 'blocked' | 'allowHosts'> = {}): Promise<ReadPage> {
  const start = normalizeUrl(input);
  assertPublic(start, opts.allowHosts);
  if (isBlockedHost(start.hostname, opts.blocked)) throw new WebError(`${start.hostname} is on the blocked sites list in Settings.`, 'unsupported');
  const hit = pageCache.get(start.href);
  if (hit && Date.now() - hit.at < CACHE_MS && stillAllowed(hit, opts)) return hit.page;
  const via = { hops: [] as string[], allowedHops: [] as string[] };
  const first = toPage(await fetchPublic(start, opts, via));
  let page = first.page;
  let at = first;
  const seen = new Set([page.url]);
  for (let hop = 0; at.follow && hop < 2 && !seen.has(at.follow); hop++) {
    try {
      at = toPage(await fetchPublic(normalizeUrl(at.follow), opts, via));
    } catch (e) {
      if (e instanceof WebError && e.kind === 'aborted') throw e;
      break;
    }
    seen.add(at.page.url);
    if (at.page.text.length > page.text.length) page = at.page;
  }
  remember(start.href, page, via);
  if (page.url !== start.href) remember(page.url, page, via);
  return page;
}
