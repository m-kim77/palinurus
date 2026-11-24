// Search engines for web_search: request URLs and result-page parsers. The parsers take a
// parsed Document so they can be tested without a network.
import { htmlToPlain, WebError } from './fetch';

export type EngineId = 'duckduckgo' | 'bing' | 'google' | 'wikipedia' | 'searxng' | 'brave';
export type Region = 'kr' | 'us' | 'jp' | 'global';

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  /** Publication or crawl date when the engine shows one (YYYY-MM-DD or the engine's own words). */
  date?: string;
}

export const ENGINE_LABEL: Record<EngineId, string> = {
  duckduckgo: 'DuckDuckGo',
  bing: 'Bing',
  google: 'Google',
  wikipedia: 'Wikipedia',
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

// ---- DuckDuckGo (html.duckduckgo.com: plain HTML, no JavaScript needed) ----

const DDG_REGION: Record<Region, string> = { kr: 'kr-kr', us: 'us-en', jp: 'jp-jp', global: 'wt-wt' };

export function duckduckgoUrl(query: string, region: Region) {
  return `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}&kl=${DDG_REGION[region]}`;
}

/** DuckDuckGo wraps result links as //duckduckgo.com/l/?uddg=<the real URL>. */
export function decodeDuckDuckGoHref(href: string | null): string | undefined {
  if (!href) return;
  try {
    const u = new URL(href, 'https://duckduckgo.com');
    if (/(^|\.)duckduckgo\.com$/.test(u.hostname)) return httpUrl(u.searchParams.get('uddg'));
    return httpUrl(u.href);
  } catch {
    return;
  }
}

export function parseDuckDuckGo(doc: Document): SearchResult[] {
  // A bot check instead of results: "anomaly" modal or a challenge form.
  if (doc.querySelector('.anomaly-modal, #challenge-form, form[action*="anomaly"]')) {
    throw new WebError('DuckDuckGo showed a bot check instead of results.', 'blocked');
  }
  const out: SearchResult[] = [];
  for (const r of Array.from(doc.querySelectorAll('.result'))) {
    if (r.matches('.result--ad, .result--ad--small') || r.querySelector('.badge--ad')) continue;
    const a = r.querySelector('a.result__a');
    const url = decodeDuckDuckGoHref(a?.getAttribute('href') ?? null);
    if (!a || !url) continue;
    const date = /\d{4}-\d{2}-\d{2}/.exec(r.querySelector('.result__extras__url')?.textContent ?? '')?.[0];
    out.push({ title: clean(a.textContent), url, snippet: clean(r.querySelector('.result__snippet')?.textContent), date });
  }
  if (!out.length && !doc.querySelector('.no-results, .result--no-result') && !doc.querySelector('#links')) {
    throw new WebError('DuckDuckGo returned a page without results (it may be blocking automated searches).', 'blocked');
  }
  return out;
}

// ---- Bing ----

const BING_REGION: Record<Region, string> = { kr: 'setlang=ko&cc=KR', us: 'setlang=en&cc=US', jp: 'setlang=ja&cc=JP', global: 'setlang=en' };

export function bingUrl(query: string, region: Region) {
  return `https://www.bing.com/search?q=${encodeURIComponent(query)}&${BING_REGION[region]}`;
}

/** Bing links go through bing.com/ck/a?…&u=a1<base64url of the real URL>. */
export function decodeBingHref(href: string | null): string | undefined {
  if (!href) return;
  try {
    const u = new URL(href, 'https://www.bing.com');
    if (/(^|\.)bing\.com$/.test(u.hostname) && u.pathname.startsWith('/ck/')) {
      const p = u.searchParams.get('u');
      if (!p) return;
      const b64 = p.replace(/^a1/, '').replace(/-/g, '+').replace(/_/g, '/');
      const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
      return httpUrl(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
    }
    return httpUrl(u.href);
  } catch {
    return;
  }
}

export function parseBing(doc: Document): SearchResult[] {
  if (doc.querySelector('#b_captcha, .captcha, #turnstile-widget, iframe[src*="challenges.cloudflare.com"]')) {
    throw new WebError('Bing showed a bot check instead of results.', 'blocked');
  }
  const out: SearchResult[] = [];
  for (const r of Array.from(doc.querySelectorAll('#b_results > li.b_algo, li.b_algo'))) {
    const a = r.querySelector('h2 a');
    const url = decodeBingHref(a?.getAttribute('href') ?? null);
    if (!a || !url) continue;
    const snippetEl = r.querySelector('.b_caption p, p[class*="b_lineclamp"], .b_algoSlug, .b_snippet, .b_caption');
    let snippet = clean(snippetEl?.textContent).replace(/\s*…?\s*(Read more|자세히 읽기|더 보기)$/i, '…');
    let date: string | undefined;
    // "2026년 10월 29일 · text" / "Oct 29, 2026 · text"
    const m = /^(.{6,24}?)\s*·\s*(.+)$/.exec(snippet);
    if (m && /\d/.test(m[1])) {
      date = m[1];
      snippet = m[2];
    }
    if (out.some((x) => x.url === url)) continue;
    out.push({ title: clean(a.textContent), url, snippet, date });
  }
  if (!out.length && !doc.querySelector('.b_no, #b_results')) {
    throw new WebError('Bing returned a page without results (it may be blocking automated searches).', 'blocked');
  }
  return out;
}

// ---- Google (rendered in a background tab: its results page needs JavaScript) ----

const GOOGLE_REGION: Record<Region, string> = { kr: '&hl=ko&gl=kr', us: '&hl=en&gl=us', jp: '&hl=ja&gl=jp', global: '' };

export function googleUrl(query: string, region: Region, base = 'https://www.google.com') {
  return `${base.replace(/\/+$/, '')}/search?q=${encodeURIComponent(query)}${GOOGLE_REGION[region]}`;
}

/** Google itself (the results page, maps, images…) — not its product sites like support.google.com or cloud.google.com, which are real results. */
const GOOGLE_SITE = /^(www\.)?google\.[a-z]{2,3}(\.[a-z]{2})?$/;
const GOOGLE_SERVICE = /^(maps|images|news|translate|accounts|policies|webcache|consent)\.google\.[a-z]{2,3}(\.[a-z]{2})?$/;
/** The results page's own links (more results, maps, image search, settings): not results. Product pages on www.google.com (/chrome/, /gmail/about/) are. */
function isGoogleNavigation(u: URL): boolean {
  if (GOOGLE_SERVICE.test(u.hostname)) return true;
  if (!GOOGLE_SITE.test(u.hostname)) return false;
  // The results page's own endpoints only; /search/howsearchworks/, /maps/about/ and
  // /finance/quote/… are real pages that show up as results.
  return /^\/(|search|url|imgres|webhp|preferences|setprefs|advanced_search|maps)$/.test(u.pathname) || /^\/(sorry|maps\/(place|search|dir|@))\b/.test(u.pathname);
}

/** The rendered results page as HTML (outerHTML of the tab), parsed here. pageUrl resolves relative links. */
export function parseGoogle(doc: Document, pageUrl: string): SearchResult[] {
  const loc = new URL(pageUrl);
  if (/^\/sorry\//.test(loc.pathname) || doc.querySelector('#captcha-form, form[action*="/sorry/"], #recaptcha')) {
    throw new WebError('Google asked to prove this is not a robot.', 'blocked');
  }
  if (/^consent\./.test(loc.hostname)) throw new WebError('Google showed its cookie consent page instead of results.', 'blocked');
  const out: SearchResult[] = [];
  const seen = new Set<string>();
  for (const h3 of Array.from(doc.querySelectorAll('#search a h3, #rso a h3, #botstuff a h3, #main a h3'))) {
    const a = h3.closest('a');
    let href: string | undefined;
    try {
      const u = new URL(a?.getAttribute('href') ?? '', pageUrl);
      href = GOOGLE_SITE.test(u.hostname) && u.pathname === '/url' ? httpUrl(u.searchParams.get('q') ?? u.searchParams.get('url')) : httpUrl(u.href);
    } catch {
      href = undefined;
    }
    if (!a || !href || isGoogleNavigation(new URL(href)) || seen.has(href)) continue;
    seen.add(href);
    const title = clean(h3.textContent);
    const block = a.closest('div[data-hveid], div.g, div.MjjYud, div[data-rpos]') ?? a.parentElement;
    let snippet = clean(block?.querySelector('div[data-sncf], .VwiC3b, div[style*="-webkit-line-clamp"]')?.textContent);
    if (!snippet && block) snippet = clean(block.textContent).replace(title, '').trim();
    let date: string | undefined;
    // "2026. 10. 29. — text", "Oct 29, 2026 — text", "3 days ago — text"
    const m = /^(.{6,24}?)\s+[—–]\s+(.+)$/.exec(snippet);
    if (m && /\d/.test(m[1]) && m[1].trim().split(/\s+/).length <= 5) {
      date = m[1];
      snippet = m[2];
    }
    out.push({ title, url: href, snippet: snippet.slice(0, 400), date });
  }
  if (!out.length && !doc.querySelector('#search, #rso, #topstuff, #res')) throw new WebError('Google returned a page without results.', 'blocked');
  return out;
}

// ---- Relevance: some engines answer anonymous requests with results for another query ----

const STOP = new Set([
  'the', 'a', 'an', 'of', 'and', 'or', 'to', 'in', 'on', 'for', 'is', 'are', 'how', 'what', 'why', 'when', 'which', 'with', 'by', 'vs', 'from', 'at', 'it', 'be', 'do', 'does', 'can', 'i', 'my', 'about',
  // Korean question words and endings that results rarely repeat.
  '어때', '뭐야', '뭐', '무엇', '어떻게', '알려줘', '알려', '해줘', '좀', '대해', '관련', '있어', '있나', '방법은', '언제', '어디',
]);

export function queryTerms(query: string): string[] {
  return [
    ...new Set(
      query
        .toLowerCase()
        .replace(/\b(site|inurl|intitle|filetype):\S+/g, ' ')
        .replace(/[-+"'“”‘’()[\]{}:;,.!?|/\\<>*~^]+/g, ' ')
        .split(/\s+/)
        // "nextjs라우팅", "chatgpt로": Hangul and other letters written together are separate
        // words; accented Latin letters stay inside their word ("günstige", "thời").
        .flatMap((w) => w.split(/(?<=[가-힣])(?=[^가-힣])|(?<=[^가-힣])(?=[가-힣])/))
        .filter((w) => w.length >= 2 && !STOP.has(w)),
    ),
  ];
}

/**
 * Korean words that English pages write in English: developer searches in Korean often get
 * English answers ("리액트 useEffect 무한 루프" → "Infinite loop in useEffect").
 */
const KO_EN: Record<string, string[]> = {
  크롬: ['chrome'], 파이썬: ['python'], 자바스크립트: ['javascript'], 타입스크립트: ['typescript'], 자바: ['java'], 리액트: ['react'], 노드: ['node'],
  리눅스: ['linux'], 윈도우: ['windows'], 맥북: ['macbook'], 아이폰: ['iphone'], 안드로이드: ['android'], 구글: ['google'], 유튜브: ['youtube'], 깃허브: ['github'], 도커: ['docker'],
  확장: ['extension*'], 프로그램: ['program*', 'app'], 사이드: ['side'], 패널: ['panel'], 무한: ['infinite'], 루프: ['loop'], 리스트: ['list'], 정렬: ['sort*'],
  설치: ['install*'], 다운로드: ['download*'], 오류: ['error'], 에러: ['error'], 버전: ['version*'], 함수: ['function*'], 배열: ['array'], 문자열: ['string'], 변수: ['variable*'],
  클래스: ['class*'], 라우팅: ['routing', 'router', 'route'], 라우터: ['router'], 설정: ['config*', 'setting*', 'setup'], 만들: ['create', 'build', 'make'], 개발: ['develop*'], 가격: ['price', 'pricing'], 요금: ['pricing', 'price'],
  날씨: ['weather'], 뉴스: ['news'], 출시: ['release*', 'launch*'], 업데이트: ['update*'], 서버: ['server'], 데이터베이스: ['database'], 이미지: ['image'], 동영상: ['video'], 비디오: ['video'],
  검색: ['search*'], 번역: ['translat*'], 모델: ['model'], 사용법: ['how to', 'usage', 'guide'], 예제: ['example'], 튜토리얼: ['tutorial'], 문서: ['doc', 'documentation'], 비교: ['vs', 'compar*'],
  성능: ['performance'], 보안: ['security'], 로그인: ['login', 'sign in'], 브라우저: ['browser'], 웹: ['web'], 앱: ['app'], 게임: ['game'], 여행: ['travel*', 'trip'], 코스: ['course', 'itinerary'],
  사용: ['use', 'using'], 방법: ['how'], 차이: ['differ*', 'vs'], 최신: ['latest', 'new'], 지원: ['support*'], 테스트: ['test*'], 자동화: ['automat*'], 컴포넌트: ['component*'], 상태: ['state'],
  북마크: ['bookmark*'], 동기화: ['sync*'], 광고: ['ad', 'advert*', 'adblock*'], 차단: ['block*'], 삭제: ['delete', 'remove', 'deleting', 'removing'], 단축키: ['shortcut*'], 가상환경: ['virtualenv', 'venv', 'virtual environment'], 비밀번호: ['password*'],
  계정: ['account*'], 결제: ['payment*', 'billing'], 환율: ['exchange rate*'], 주가: ['stock', 'share price'], 항공권: ['flight*'], 호텔: ['hotel'], 맛집: ['restaurant*'], 레시피: ['recipe'],
  안됨: ['not working', "doesn't work", 'fix'], 안되: ['not working', 'fix'], 해결: ['fix', 'solve', 'solution', 'solving'], 원인: ['cause', 'why'], 느림: ['slow'], 속도: ['speed'], 메모리: ['memory'], 파일: ['file'],
};

/** "stem*" matches anywhere ("translat*" → translation); a plain word only as a whole word (plural too), so "ad" isn't found in "download". */
function hasWord(hay: string, w: string): boolean {
  if (w.endsWith('*')) return hay.includes(w.slice(0, -1));
  return new RegExp(`(^|[^a-z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}s?($|[^a-z0-9])`).test(hay);
}
const HANGUL = /[가-힣]/;

/** English words a Korean query word stands for (by its start, so endings don't matter). */
function englishFor(term: string): string[] | undefined {
  for (const [ko, en] of Object.entries(KO_EN)) if (term.startsWith(ko)) return en;
}

/**
 * How well the best single result matches the query: the share of the query's words in its
 * title, snippet and URL (0–1). One result has to match most of the query; words scattered
 * over several unrelated results don't add up ("Java version history" for a Chrome API
 * question). Korean words match on their first two syllables, so particles and endings
 * don't count against them (크롬은 / 크롬을, 만들기 / 만들어). Against a result with no Korean
 * in it, a Korean word counts through its English equivalent, or not at all when it has none.
 */
export function relevance(query: string, results: SearchResult[]): number {
  const terms = queryTerms(query);
  if (!terms.length || !results.length) return 1;
  const decode = (u: string) => {
    try {
      return decodeURIComponent(u);
    } catch {
      return u;
    }
  };
  let best = 0;
  for (const r of results) {
    const hay = `${r.title} ${r.snippet} ${decode(r.url)}`.toLowerCase();
    const korean = HANGUL.test(`${r.title} ${r.snippet}`);
    let landing = true;
    try {
      landing = new URL(r.url).pathname.split('/').filter(Boolean).length <= 1;
    } catch {
      // keep true
    }
    let counted = 0;
    let hit = 0;
    for (const t of terms) {
      if (hay.includes(t) || (/^[가-힣]{3,}$/.test(t) && hay.includes(t.slice(0, 2)))) {
        counted++;
        hit++;
        continue;
      }
      const en = HANGUL.test(t) ? englishFor(t) : undefined;
      if (en?.some((w) => hasWord(hay, w))) {
        counted++;
        hit++;
      } else if (!HANGUL.test(t) || korean || en) counted++;
      // A Korean word with no English equivalent we know can't be checked against an English
      // page. Against a site's front page (the shape of the junk: youtube.com/, python.org/)
      // it counts half, so one brand word can't carry it; against a deeper page, not at all,
      // so loanword-heavy coding questions still match their Stack Overflow answer.
      else if (landing) counted += 0.5;
    }
    if (counted) best = Math.max(best, hit / counted);
  }
  return best;
}

/**
 * Results that look like an answer to some other query. Not judged when the query is a
 * single word (engines correct misspellings: "pyhton") or has Chinese or Japanese in it
 * (written without spaces, so its words can't be matched one by one).
 */
export function looksUnrelated(query: string, results: SearchResult[]): boolean {
  const terms = queryTerms(query);
  if (terms.length < 2 || !results.length || terms.some((t) => /[\u3040-\u30ff\u3400-\u9fff]/.test(t))) return false;
  return relevance(query, results) < 0.5;
}

// ---- Wikipedia (MediaWiki search API; the fallback when web engines fail) ----

export function wikipediaLang(query: string, region: Region): string {
  if (/[가-힣]/.test(query)) return 'ko';
  if (/[぀-ヿ]/.test(query)) return 'ja';
  if (/[一-鿿]/.test(query) && region !== 'kr') return region === 'jp' ? 'ja' : 'zh';
  return region === 'kr' ? 'ko' : region === 'jp' ? 'ja' : 'en';
}

export function wikipediaUrl(query: string, lang: string, limit: number) {
  return `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&format=json&utf8=1&srlimit=${limit}&srprop=snippet|timestamp`;
}

export function parseWikipedia(body: any, lang: string): SearchResult[] {
  const hits: any[] = body?.query?.search;
  if (!Array.isArray(hits)) throw new WebError(`Wikipedia answered without search results${body?.error?.info ? `: ${body.error.info}` : ''}.`, 'http');
  return hits
    .filter((h) => h?.title)
    .map((h) => ({
      title: String(h.title),
      url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(String(h.title).replace(/ /g, '_'))}`,
      snippet: htmlToPlain(String(h.snippet ?? '')),
      date: typeof h.timestamp === 'string' ? h.timestamp.slice(0, 10) : undefined,
    }));
}

// ---- SearXNG (self-hosted metasearch; JSON when enabled in its settings, else its HTML page) ----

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
