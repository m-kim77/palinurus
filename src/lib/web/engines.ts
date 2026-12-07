// Search engines for web_search: request URLs and API/SearXNG response parsers.
// Google results are extracted directly from the live DOM inside a background tab (tab.ts).
import { htmlToPlain, WebError } from './fetch';

export type EngineId = 'google' | 'searxng' | 'brave';
export type Region = 'kr' | 'us' | 'jp' | 'global';

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  /** Publication or crawl date when the engine shows one (YYYY-MM-DD or the engine's own words). */
  date?: string;
}

export const ENGINE_LABEL: Record<EngineId, string> = {
  google: 'Google',
  searxng: 'SearXNG',
  brave: 'Brave Search',
};

const clean = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();

function httpUrl(raw: string | null | undefined): string | undefined {
  if (!raw) return;
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : undefined;
  } catch {
    return;
  }
}

// ---- Google (background tab DOM extraction in tab.ts) ----

const GOOGLE_REGION: Record<Region, string> = { kr: '&hl=ko&gl=kr', us: '&hl=en&gl=us', jp: '&hl=ja&gl=jp', global: '' };

export function googleUrl(query: string, region: Region, base = 'https://www.google.com') {
  return `${base.replace(/\/+$/, '')}/search?q=${encodeURIComponent(query)}${GOOGLE_REGION[region]}`;
}

// ---- SearXNG (self-hosted metasearch; JSON when enabled, else its HTML page) ----

const SEARX_LANG: Record<Region, string> = { kr: 'ko-KR', us: 'en-US', jp: 'ja-JP', global: 'all' };

/** "searx.example.org" or "localhost:8080" as typed in Settings: add the scheme it needs. */
export function withScheme(address: string): string {
  const a = address.trim();
  if (/^https?:\/\//i.test(a)) return a;
  const host = a.replace(/[/:?#].*$/, '');
  const local = host === 'localhost' || !host.includes('.') || /^(127|10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(host) || /\.(local|lan|internal|home\.arpa)$/i.test(host);
  return `${local ? 'http' : 'https'}://${a}`;
}

export function searxngUrl(base: string, query: string, region: Region, json: boolean) {
  const b = withScheme(base).replace(/\/+$/, '').replace(/\/search$/, '');
  return `${b}/search?q=${encodeURIComponent(query)}&language=${SEARX_LANG[region]}&safesearch=1${json ? '&format=json' : ''}`;
}

export function parseSearxngJson(body: any): SearchResult[] {
  if (!Array.isArray(body?.results)) throw new WebError('SearXNG answered without a results list.', 'http');
  return body.results
    .map((r: any) => ({
      title: clean(r?.title),
      url: httpUrl(r?.url),
      snippet: clean(r?.content),
      date: typeof r?.publishedDate === 'string' && r.publishedDate ? r.publishedDate.slice(0, 10) : undefined,
    }))
    .filter((r: SearchResult) => r.url) as SearchResult[];
}

export function parseSearxngHtml(doc: Document, base: string): SearchResult[] {
  const out: SearchResult[] = [];
  for (const r of Array.from(doc.querySelectorAll('article.result, div.result'))) {
    const a = r.querySelector('h3 a, a.url_header, a.url_wrapper');
    let url: string | undefined;
    try {
      url = httpUrl(new URL(a?.getAttribute('href') ?? '', base).href);
    } catch {
      url = undefined;
    }
    if (!a || !url) continue;
    out.push({ title: clean(r.querySelector('h3')?.textContent ?? a.textContent), url, snippet: clean(r.querySelector('p.content, .content')?.textContent) });
  }
  if (!out.length && !doc.querySelector('#results, #urls, .results')) throw new WebError('The SearXNG address did not return a SearXNG results page.', 'http');
  return out;
}

// ---- Brave Search API (needs a free API key) ----

const BRAVE_REGION: Record<Region, string> = { kr: '&country=KR&search_lang=ko', us: '&country=US&search_lang=en', jp: '&country=JP&search_lang=jp', global: '' };

export function braveUrl(query: string, region: Region, count: number) {
  return `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${Math.min(20, count)}${BRAVE_REGION[region]}`;
}

export function parseBrave(body: any): SearchResult[] {
  const list: any[] = body?.web?.results;
  if (!Array.isArray(list)) {
    if (body?.type === 'ErrorResponse' || body?.error) throw new WebError(`Brave Search API: ${clean(body?.error?.detail ?? body?.error?.code ?? 'error')}`, 'http');
    return [];
  }
  return list
    .map((r) => ({ title: htmlToPlain(String(r?.title ?? '')), url: httpUrl(r?.url), snippet: htmlToPlain(String(r?.description ?? '')), date: r?.age ? clean(r.age) : undefined }))
    .filter((r) => r.url) as SearchResult[];
}
