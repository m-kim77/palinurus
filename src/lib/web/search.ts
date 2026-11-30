// web_search: one query through the chosen engine, falling back to the others when an
// engine blocks or fails, and reading a page as text.
import {
  bingUrl,
  braveUrl,
  duckduckgoUrl,
  ENGINE_LABEL,
  googleUrl,
  looksUnrelated,
  parseBing,
  parseBrave,
  parseDuckDuckGo,
  parseGoogle,
  parseSearxngHtml,
  parseSearxngJson,
  parseWikipedia,
  relevance,
  searxngUrl,
  wikipediaLang,
  wikipediaUrl,
  type EngineId,
  type Region,
  type SearchResult,
} from './engines';
import { ANSI, assertPublic, fetchPage, isAllowedHost, isPrivateIp, normalizeUrl, parseHtml, WebError, type FetchedPage } from './fetch';
import { knownProxy, netWatchAvailable, proxyAddress, resolvesPrivate, waitForRecord, watchNetwork } from './netwatch';
import { extractReadable } from './readable';
import { renderInTab } from './tab';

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
  /** May search Google in a background tab when the other engines fail (default true). */
  useTabs?: boolean;
  /** Google's address (default https://www.google.com); tests point it at a local page. */
  googleUrl?: string;
  /** Local or intranet hosts the user lets web_search read anyway (an internal wiki). */
  allowHosts?: string[];
  signal?: AbortSignal;
}

export interface SearchOutcome {
  query: string;
  engine: EngineId;
  region: Region;
  results: SearchResult[];
  /** Engines tried before the one that answered, with why they did not. */
  skipped: { engine: EngineId; reason: string }[];
  /** Results came from Wikipedia because every web engine failed. */
  wikipediaOnly: boolean;
  /** Results hidden by the blocked-sites list. */
  hidden: number;
  /** No engine gave results that matched the query well; these are the closest. */
  weak?: boolean;
}

const ENGINE_TIMEOUT_MS = 9000;
const TAB_TIMEOUT_MS = 15000;
/**
 * An engine that blocked us is skipped for a while (unless nothing else is left): two
 * minutes, doubling while it keeps blocking, up to half an hour. DuckDuckGo shows its bot
 * check to an address for a good while after a burst of searches.
 */
const HOLD_MS = 2 * 60 * 1000;
const MAX_HOLD_MS = 30 * 60 * 1000;
const failures = new Map<EngineId, { at: number; count: number }>();

function heldUntil(engine: EngineId): number {
  const f = failures.get(engine);
  return f ? f.at + Math.min(MAX_HOLD_MS, HOLD_MS * 2 ** (f.count - 1)) : 0;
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
 * The engines to try for a setting, in order: the chosen one, then DuckDuckGo and Bing
 * (plain requests), then Google in a background tab. Wikipedia comes after all of them.
 */
export function engineOrder(setting: EngineSetting | undefined, opts: Pick<WebOptions, 'searxngUrl' | 'braveKey' | 'useTabs'>): EngineId[] {
  // "Wikipedia only" means it: the query goes nowhere else.
  if (setting === 'wikipedia') return ['wikipedia'];
  const chosen = !setting || setting === 'auto' ? [] : [setting];
  // A configured SearXNG or Brave key is the user's preferred engine even in auto.
  const preferred: EngineId[] = [...(opts.searxngUrl ? (['searxng'] as const) : []), ...(opts.braveKey ? (['brave'] as const) : [])];
  const fallback: EngineId[] = ['duckduckgo', 'bing', ...(opts.useTabs === false ? [] : (['google'] as const))];
  const order = [...chosen, ...(setting === 'auto' || !setting ? preferred : []), ...fallback];
  return [...new Set(order)].filter((e) => e !== 'wikipedia');
}

function reasonOf(e: unknown): string {
  if (e instanceof WebError) {
    if (e.kind === 'blocked') return 'blocked automated searches (bot check)';
    if (e.kind === 'timeout') return 'timed out';
    if (e.kind === 'http') return e.status ? `HTTP ${e.status}` : e.message;
    return e.message;
  }
  return (e as Error)?.message ?? String(e);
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

function checkStatus(page: FetchedPage) {
  if (page.status === 429 || page.status === 403 || page.status === 202) throw new WebError(`HTTP ${page.status}`, 'blocked', page.status);
  if (page.status >= 400) throw new WebError(`HTTP ${page.status}`, 'http', page.status);
}

async function runEngine(engine: EngineId, query: string, region: Region, want: number, opts: WebOptions): Promise<SearchResult[]> {
  switch (engine) {
    case 'duckduckgo': {
      const page = await fetchPage(duckduckgoUrl(query, region), { signal: opts.signal, timeoutMs: ENGINE_TIMEOUT_MS });
      // DuckDuckGo answers its bot check with 202.
      checkStatus(page);
      return parseDuckDuckGo(parseHtml(page.text));
    }
    case 'bing': {
      const page = await fetchPage(bingUrl(query, region), { signal: opts.signal, timeoutMs: ENGINE_TIMEOUT_MS });
      checkStatus(page);
      return parseBing(parseHtml(page.text));
    }
    case 'google': {
      const page = await renderInTab(googleUrl(query, region, opts.googleUrl), { signal: opts.signal, timeoutMs: TAB_TIMEOUT_MS });
      return parseGoogle(parseHtml(page.html), page.url);
    }
    case 'wikipedia': {
      const lang = wikipediaLang(query, region);
      return parseWikipedia(await getJson(wikipediaUrl(query, lang, want), opts), lang);
    }
    case 'searxng': {
      if (!opts.searxngUrl) throw new WebError('No SearXNG address is set in Settings.', 'unsupported');
      try {
        return parseSearxngJson(await getJson(searxngUrl(opts.searxngUrl, query, region, true), opts));
      } catch (e) {
        // format=json is off by default in SearXNG (403); its HTML page works everywhere.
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

export async function webSearch(query: string, opts: WebOptions = {}): Promise<SearchOutcome> {
  const q = query.trim();
  const want = Math.min(10, Math.max(1, opts.results ?? 5));
  const region = resolveRegion(opts.region, q);
  const skipped: SearchOutcome['skipped'] = [];
  const order = engineOrder(opts.engine, opts);
  const now = Date.now();
  const fresh = order.filter((e) => now >= heldUntil(e));
  const held = order.filter((e) => !fresh.includes(e));
  for (const e of held) skipped.push({ engine: e, reason: 'skipped: it blocked us a moment ago' });
  /** Distinct pages the blocked list hid from engines that found nothing else. */
  const hiddenWhenEmpty = new Set<string>();
  const finish = (engine: EngineId, list: SearchResult[], wikipediaOnly: boolean): SearchOutcome & { hiddenKeys: string[] } => {
    // Counted per engine: the note is about the results the model is shown.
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
      const key = dedupeKey(r.url);
      if (seen.has(key)) continue;
      seen.add(key);
      results.push(r);
      if (results.length >= want) break;
    }
    return { query: q, engine, region, results, skipped, wikipediaOnly, hidden: hiddenKeys.length, hiddenKeys };
  };
  const note = (engine: EngineId, reason: string) => {
    const i = skipped.findIndex((s) => s.engine === engine);
    if (i >= 0) skipped.splice(i, 1);
    skipped.push({ engine, reason });
  };
  /** An engine that worked but found nothing (or only blocked sites). */
  let answered: EngineId | undefined;
  /** The best of the result lists that did not look like an answer to this query. */
  let unrelated: { out: SearchOutcome; score: number } | undefined;
  const attempt = async (engine: EngineId, wikipediaOnly: boolean): Promise<SearchOutcome | undefined> => {
    if (opts.signal?.aborted) throw new WebError('Cancelled.', 'aborted');
    try {
      const list = await runEngine(engine, q, region, want, opts);
      failures.delete(engine);
      const i = skipped.findIndex((s) => s.engine === engine);
      if (i >= 0) skipped.splice(i, 1);
      const out = finish(engine, list, wikipediaOnly);
      if (out.results.length && looksUnrelated(q, out.results)) {
        // Bing answers some anonymous requests with results for a single word of the query.
        const score = relevance(q, out.results);
        if (!unrelated || score > unrelated.score) unrelated = { out, score };
        note(engine, 'results did not match the query');
        return;
      }
      if (out.results.length) return out;
      // Engines differ a lot on rarer (and non-English) queries: let the next one try.
      answered ??= engine;
      for (const k of out.hiddenKeys) hiddenWhenEmpty.add(k);
      note(engine, list.length ? 'all results were on blocked sites' : 'no results');
    } catch (e) {
      if (e instanceof WebError && e.kind === 'aborted') throw e;
      if (e instanceof WebError && (e.kind === 'blocked' || e.kind === 'timeout' || e.kind === 'network')) {
        failures.set(engine, { at: Date.now(), count: (failures.get(engine)?.count ?? 0) + 1 });
      }
      note(engine, reasonOf(e));
    }
  };
  // Held engines go last: better a second try than no answer.
  for (const engine of [...fresh, ...held]) {
    const out = await attempt(engine, false);
    if (out) return out;
  }
  // Last resort, like Unsloth Studio: an encyclopedia search still answers many questions.
  if (!order.includes('wikipedia')) {
    const out = await attempt('wikipedia', true);
    if (out) return out;
  }
  if (unrelated) {
    // Better weak results, marked as such, than none.
    const best = unrelated.out;
    return { ...best, skipped: skipped.filter((s) => s.engine !== best.engine), weak: true };
  }
  // Nothing found: the blocked list may be why, and the model should be able to say so.
  if (answered) return { ...finish(answered, [], false), hidden: hiddenWhenEmpty.size };
  throw new WebError(`Web search failed: ${skipped.map((s) => `${ENGINE_LABEL[s.engine]} ${s.reason}`).join('; ')}.`, 'network');
}

/** For tests: forget which engines failed recently. */
export function resetEngineHolds() {
  failures.clear();
}

// ---- Reading a page ----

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
/** hops: every address the page's text came through; allowedHops: those read only because Settings allowed the host. */
interface Cached {
  page: ReadPage;
  at: number;
  hops: string[];
  allowedHops: string[];
}
const cache = new Map<string, Cached>();
const CACHE_MS = 10 * 60 * 1000;

function remember(key: string, page: ReadPage, via: Pick<Cached, 'hops' | 'allowedHops'>) {
  cache.delete(key);
  cache.set(key, { page, at: Date.now(), ...via });
  while (cache.size > 12) cache.delete(cache.keys().next().value!);
}

const MAX_REDIRECTS = 6;

/**
 * Downloads a public page, following redirects one hop at a time. Every hop is checked by name
 * before the request goes out, and by the address Chrome actually connected to afterwards
 * (webRequest), so neither a redirect nor a public name that resolves to a local address
 * (127.0.0.1.nip.io, DNS rebinding) reaches the user's network. A refusal after connecting
 * reads exactly like a failed connection, so the answers don't map which local ports are open.
 */
/** Whether a cached page may still be used with today's settings: it is not if any address it came through is now refused. */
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
  // A host may have been read only because it was allowed then (a public name pointing into the network).
  return hit.allowedHops.every((h) => isAllowedHost(new URL(h), opts.allowHosts));
}

async function fetchPublic(
  start: URL,
  opts: Pick<WebOptions, 'signal' | 'blocked' | 'allowHosts'>,
  via: Pick<Cached, 'hops' | 'allowedHops'> = { hops: [], allowedHops: [] },
): Promise<FetchedPage & { finalUrl: URL }> {
  const watch = netWatchAvailable();
  const refused = (u: URL) => new WebError(`Could not connect to ${u.host}.`, 'network');
  /**
   * Through a proxy the connected address is the proxy's, so the name is looked up over
   * DNS-over-HTTPS: only a name that resolves to public addresses there is read. A failed or
   * empty lookup (an intranet-only name, NXDOMAIN) is refused.
   */
  const checkName = async (u: URL) => {
    // An IP literal already passed assertPublic; there is no name to look up.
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
      // Without webRequest (tests): redirects are followed by fetch; check where they ended.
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
    // This request's own record (a redirect to the same URL is a new request with a new record).
    const rec = await waitForRecord(url.href, mark);
    const ip = rec && rec.kind !== 'error' ? rec.ip : undefined;
    // Chrome's own redirects (HSTS upgrading http:// to https://) connect nowhere and report no
    // address; the next hop is checked as usual. Anything else without an address is refused.
    const internalRedirect = res.type === 'opaqueredirect' && rec?.kind === 'redirect' && !ip;
    if (!ip && !allowed && !internalRedirect) throw refused(url);
    if (ip && isPrivateIp(ip) && !allowed) {
      // A private address is either the user's proxy (then check the name) or their network.
      // Offices spread a proxy over several addresses (PAC, round robin, IPv4 and IPv6): an
      // address other than the last probe's asks again; behind a proxy the name decides.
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

/** A MIME type safe to repeat to the model (the header is the server's text). */
function mimeOf(contentType: string): string {
  const m = contentType.split(';')[0].trim().toLowerCase();
  return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(m) ? m : '';
}

/** One downloaded document as text, or the frame/redirect it points to. */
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

/**
 * A public web page as text. A near-empty page that only holds a frame or a meta refresh
 * (old framesets, Naver blog) is followed up to twice; the result is whichever page of the
 * chain has the most text.
 */
export async function readPage(input: string, opts: Pick<WebOptions, 'signal' | 'blocked' | 'allowHosts'> = {}): Promise<ReadPage> {
  const start = normalizeUrl(input);
  assertPublic(start, opts.allowHosts);
  if (isBlockedHost(start.hostname, opts.blocked)) throw new WebError(`${start.hostname} is on the blocked sites list in Settings.`, 'unsupported');
  const hit = cache.get(start.href);
  if (hit && Date.now() - hit.at < CACHE_MS && stillAllowed(hit, opts)) return hit.page;
  const via = { hops: [] as string[], allowedHops: [] as string[] };
  const first = toPage(await fetchPublic(start, opts, via));
  // Follow the chain (meta refresh → frameset → frame) and keep the page with the most text:
  // the pages in between are near-empty by definition.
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
  // Under both addresses: the model continues with the URL the result names (after redirects).
  remember(start.href, page, via);
  if (page.url !== start.href) remember(page.url, page, via);
  return page;
}
