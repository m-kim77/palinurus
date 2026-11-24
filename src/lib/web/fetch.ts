// Fetching for the web_search tool. It runs in the side panel: extension pages skip CORS
// (host_permissions <all_urls>) and send the browser's own headers, so search engines see
// a normal Chrome. No cookies are sent: pages are read as a logged-out visitor.

export type WebErrorKind = 'blocked' | 'http' | 'network' | 'timeout' | 'unsupported' | 'private' | 'aborted';

export class WebError extends Error {
  constructor(
    message: string,
    public kind: WebErrorKind,
    public status?: number,
  ) {
    super(message);
  }
}

/**
 * Names that only resolve inside a home or office network, reserved test names (Laravel
 * Valet and friends serve local dev sites as *.test), and public wildcard-DNS services that
 * answer with whatever IP is written in the name (127.0.0.1.nip.io → 127.0.0.1).
 */
const LOCAL_SUFFIX =
  /(^|\.)(localhost|local|internal|intranet|lan|home|corp|home\.arpa|test|nip\.io|sslip\.io|xip\.io|traefik\.me|localtest\.me|lvh\.me|vcap\.me|lacolhost\.com|localhost\.direct)$/i;

/** A private IPv4 address written inside a name: 192.168.0.1.example.com, 10-0-0-1.example.com. */
function embedsPrivateV4(h: string): boolean {
  for (const m of h.matchAll(/(?:^|[.-])(\d{1,3})[.-](\d{1,3})[.-](\d{1,3})[.-](\d{1,3})(?=$|[.-])/g)) {
    const parts = m.slice(1, 5).map(Number);
    if (parts.every((n) => n <= 255) && privateV4(parts[0], parts[1])) return true;
  }
  return false;
}

function privateV4(a: number, b: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) || // link-local
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    a >= 224 // multicast, reserved, broadcast
  );
}

/**
 * Local and private addresses: the model must not read the user's router, NAS, LLM server
 * or dev servers through web_search (a page could ask it to). Hostnames come from URL
 * parsing, which already turns 0x7f.1, 2130706433 and friends into dotted IPv4.
 */
export function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) return privateV4(Number(v4[1]), Number(v4[2]));
  if (h.includes(':')) {
    if (h === '::' || h === '::1') return true;
    if (/^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h)) return true; // unique local, link-local
    // IPv4-mapped (::ffff:7f00:1) and IPv4-compatible forms.
    const mapped = /^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
    if (mapped) {
      const hi = parseInt(mapped[1], 16);
      return privateV4(hi >> 8, hi & 0xff);
    }
    const dotted = /^::(?:ffff:)?(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h);
    if (dotted) return privateV4(Number(dotted[1]), Number(dotted[2]));
    return false;
  }
  // A single label ("router", "nas") is a local name.
  if (!h.includes('.')) return true;
  return LOCAL_SUFFIX.test(h) || embedsPrivateV4(h);
}

/** An IP address as Chrome reports it (webRequest details.ip): is it loopback, private, link-local…? */
export function isPrivateIp(ip: string): boolean {
  const h = ip.trim().replace(/^\[|\]$/g, '');
  if (!/^[\d.]+$/.test(h) && !h.includes(':')) return false;
  return isPrivateHost(h);
}

/**
 * Hosts the user allowed web_search to read although they are local (an intranet wiki). An
 * entry with a port ("localhost:3000") allows that port only; without one, any port.
 */
export function isAllowedHost(target: URL | string, allow: string[] | undefined): boolean {
  if (!allow?.length) return false;
  const url = typeof target === 'string' ? undefined : target;
  const h = (url ? url.hostname : String(target)).toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const port = url ? url.port || (url.protocol === 'https:' ? '443' : '80') : undefined;
  return allow.some((raw) => {
    const entry = raw
      .trim()
      .toLowerCase()
      .replace(/^[a-z]+:\/\//, '')
      .replace(/^\*\./, '')
      .replace(/[/?#].*$/, '');
    const m = /^(.*?)(?::(\d+))?$/.exec(entry);
    const d = m?.[1].replace(/^\[|\]$/g, '');
    if (!d || !(h === d || h.endsWith('.' + d))) return false;
    return !m?.[2] || port === undefined || m[2] === port;
  });
}

/**
 * A URL the model gave: adds https:// to a bare "example.com/page", keeps only http(s).
 * Throws WebError for anything else.
 */
export function normalizeUrl(input: string): URL {
  let s = input.trim().replace(/^<|>$/g, '');
  if (/^\/\//.test(s)) s = 'https:' + s;
  // A bare host, with or without a port ("example.com:8080/docs"); "example.com:" is not a scheme.
  // Ports other than HTTPS's (8080, 8000, 3000…) almost always speak plain HTTP.
  else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    const bare = /^[\w-]+(\.[\w-]+)+(?::(\d+))?([/?#]|$)/.exec(s);
    if (bare) s = (bare[2] && bare[2] !== '443' && bare[2] !== '8443' ? 'http://' : 'https://') + s;
  }
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    throw new WebError(`"${input}" is not a valid web address.`, 'unsupported');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new WebError(`Only http(s) pages can be read (got ${url.protocol}).`, 'unsupported');
  url.hash = '';
  return url;
}

export function assertPublic(url: URL, allow?: string[]) {
  if (isPrivateHost(url.hostname) && !isAllowedHost(url, allow)) {
    throw new WebError(
      `${url.host} is a local or private network address; web_search only reads public websites. To look at a local page, use navigate to open it in the tab.`,
      'private',
    );
  }
}

/** Labels Windows and Java servers send that browsers know under another name. */
const CHARSET_ALIASES: Record<string, string> = { ms949: 'euc-kr', cp949: 'euc-kr', 'x-windows-949': 'euc-kr', uhc: 'euc-kr', 'ms932': 'shift_jis', cp932: 'shift_jis', ms936: 'gbk', cp936: 'gbk' };

/** A label TextDecoder knows (after the aliases above), or undefined. */
function knownCharset(label: string | undefined): string | undefined {
  if (!label) return;
  const l = CHARSET_ALIASES[label.toLowerCase()] ?? label;
  try {
    new TextDecoder(l);
    return l;
  } catch {
    return;
  }
}

/**
 * The charset of a response: BOM, then the Content-Type header, then <meta>/<?xml?> in the
 * first bytes. A label nobody knows is skipped, as Chrome does, instead of forcing UTF-8.
 */
export function sniffCharset(bytes: Uint8Array, contentType: string): string {
  return declaredCharset(bytes, contentType) ?? 'utf-8';
}

/** The charset the response declares (BOM, header, <meta>, <?xml?>), or undefined. */
function declaredCharset(bytes: Uint8Array, contentType: string): string | undefined {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  const header = knownCharset(/charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType)?.[1]);
  if (header) return header;
  const head = new TextDecoder('windows-1252').decode(bytes.subarray(0, 4096));
  return knownCharset(/<meta[^>]+charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(head)?.[1]) ?? knownCharset(/<\?xml[^>]+encoding\s*=\s*["']([\w.:-]+)/i.exec(head)?.[1]);
}

/** Share of characters in [from, to] among the text's non-ASCII characters. */
function shareOf(s: string, from: number, to: number): number {
  let n = 0;
  let total = 0;
  for (const ch of s.slice(0, 20000)) {
    const c = ch.charCodeAt(0);
    if (c < 0x80) continue;
    total++;
    if (c >= from && c <= to) n++;
  }
  return total ? n / total : 0;
}

/** Share of replacement characters in the text (or, with nonAscii, among its non-ASCII characters). */
const replacementShare = (s: string, nonAscii = false) => {
  const sample = s.slice(0, 20000);
  let bad = 0;
  let total = 0;
  for (let i = 0; i < sample.length; i++) {
    const c = sample.charCodeAt(i);
    if (nonAscii && c < 0x80) continue;
    total++;
    if (c === 0xfffd) bad++;
  }
  return total ? bad / total : 0;
};

/**
 * The body as text. With no charset declared anywhere: UTF-8 when it decodes cleanly; else the
 * legacy CJK encoding whose result looks like that language (old Korean sites often declare
 * nothing and are EUC-KR); else UTF-8 if it is mostly valid (an excerpt cut mid-character);
 * else windows-1252, what Chrome uses for undeclared Western pages.
 */
export function decodeBody(bytes: Uint8Array, contentType: string): string {
  const declared = declaredCharset(bytes, contentType);
  if (declared) return new TextDecoder(declared).decode(bytes);
  const utf8 = new TextDecoder('utf-8').decode(bytes);
  if (replacementShare(utf8) < 0.002) return utf8;
  // Double-byte text: a lead byte followed by a second byte in the GB2312/EUC-KR range.
  let leads = 0;
  let pairs = 0;
  const n = Math.min(bytes.length, 200_000);
  for (let i = 0; i < n; i++) {
    if (bytes[i] < 0x81) continue;
    leads++;
    if (i + 1 < n && bytes[i + 1] >= 0xa1) pairs++;
    i++;
  }
  const plausible: Record<string, (t: string) => boolean> = {
    'euc-kr': (t) => shareOf(t, 0xac00, 0xd7a3) >= 0.3,
    shift_jis: (t) => shareOf(t, 0x3040, 0x30ff) >= 0.1 && shareOf(t, 0xff61, 0xff9f) <= 0.3,
    gb18030: (t) => leads > 0 && pairs / leads >= 0.7 && shareOf(t, 0x4e00, 0x9fff) >= 0.5,
  };
  for (const label of ['euc-kr', 'shift_jis', 'gb18030']) {
    const text = new TextDecoder(label).decode(bytes);
    if (replacementShare(text, true) < 0.002 && plausible[label](text)) return text;
  }
  // UTF-8 with more good characters than broken ones (Korean text with a cut excerpt) stays UTF-8;
  // Latin-1 text has no valid multi-byte sequences at all.
  const nonAscii = [...utf8.slice(0, 20000)].filter((ch) => ch.charCodeAt(0) >= 0x80);
  const broken = nonAscii.filter((ch) => ch === '\ufffd').length;
  if (nonAscii.length - broken > broken) return utf8;
  return new TextDecoder('windows-1252').decode(bytes);
}

export interface FetchedPage {
  status: number;
  /** 'opaqueredirect' when the request was made with redirect: 'manual' and the server redirected. */
  type: ResponseType;
  url: string;
  contentType: string;
  text: string;
  /** The body was longer than maxBytes and was cut there. */
  truncated: boolean;
  /** The body is not text (NUL bytes, or a PDF/ZIP/… signature): text is empty then. */
  binary?: 'pdf' | 'binary';
}

/** File signatures and NUL bytes: attachments that servers label text/plain or something unknown. */
export function looksBinary(bytes: Uint8Array, contentType: string): 'pdf' | 'binary' | undefined {
  const sig = String.fromCharCode(...bytes.subarray(0, 8));
  if (sig.startsWith('%PDF-')) return 'pdf';
  if (/^PK\x03\x04|^\xD0\xCF\x11\xE0|^Rar!|^7z\xBC\xAF|^\x1F\x8B|^\x89PNG|^GIF8|^\xFF\xD8\xFF/.test(sig)) return 'binary';
  // Text has no NUL bytes; compressed or encrypted data has a few per kilobyte. UTF-16 text has
  // many, but then a BOM or the header says so. HTML/JSON/XML with a stray NUL (sloppy CMS
  // output, which Chrome shows fine) is still text.
  const utf16 = /utf-16/i.test(contentType) || (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff);
  if (utf16) return undefined;
  let nul = 0;
  for (const b of bytes.subarray(0, 4096)) if (b === 0) nul++;
  const markup = /html|xml|json/i.test(contentType);
  return nul > (markup ? 2 : 0) ? 'binary' : undefined;
}

/** Terminal colour and cursor codes (coloured CI logs). */
export const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[()][A-Z0-9]/g;

/**
 * Decoded text that is mostly replacement characters or control codes was not text. Terminal
 * escape codes (ESC, backspace, form feed) are text: a coloured CI log is readable once they
 * are removed.
 */
export function looksGarbled(text: string): boolean {
  const sample = text.slice(0, 4000).replace(ANSI, '');
  if (sample.length < 40) return false;
  let bad = 0;
  for (const ch of sample) {
    const c = ch.charCodeAt(0);
    if (c === 0xfffd || (c < 32 && c !== 9 && c !== 10 && c !== 13 && c !== 27 && c !== 8 && c !== 12)) bad++;
  }
  return bad / sample.length > 0.05;
}

/** One signal that fires when the caller's does or when the time is up. */
function withTimeout(signal: AbortSignal | undefined, ms: number) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new WebError('timeout', 'timeout')), ms);
  const onAbort = () => ctrl.abort(signal?.reason);
  if (signal?.aborted) ctrl.abort(signal.reason);
  else signal?.addEventListener('abort', onAbort, { once: true });
  return {
    signal: ctrl.signal,
    timedOut: () => ctrl.signal.reason instanceof WebError,
    done: () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    },
  };
}

async function readLimited(res: Response, maxBytes: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const reader = res.body?.getReader();
  if (!reader) return { bytes: new Uint8Array(await res.arrayBuffer()).subarray(0, maxBytes), truncated: false };
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    if (size >= maxBytes) {
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
  }
  const out = new Uint8Array(Math.min(size, maxBytes));
  let at = 0;
  for (const c of chunks) {
    const part = c.subarray(0, out.length - at);
    out.set(part, at);
    at += part.length;
    if (at >= out.length) break;
  }
  return { bytes: out, truncated };
}

export async function fetchPage(
  url: string,
  opts: { signal?: AbortSignal; timeoutMs?: number; maxBytes?: number; headers?: Record<string, string>; accept?: string; redirect?: RequestRedirect } = {},
): Promise<FetchedPage> {
  const t = withTimeout(opts.signal, opts.timeoutMs ?? 15000);
  try {
    const res = await fetch(url, {
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: opts.redirect ?? 'follow',
      cache: 'no-store',
      signal: t.signal,
      headers: { Accept: opts.accept ?? 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8', ...opts.headers },
    });
    if (res.type === 'opaqueredirect') return { status: res.status, type: res.type, url, contentType: '', text: '', truncated: false };
    const contentType = res.headers.get('content-type') ?? '';
    const { bytes, truncated } = await readLimited(res, opts.maxBytes ?? 4 * 1024 * 1024);
    let binary = looksBinary(bytes, contentType);
    let text = binary ? '' : decodeBody(bytes, contentType);
    // Attachments sent as text/plain or an unknown type; HTML and JSON are text whatever they hold.
    if (!binary && !/html|xml|json/i.test(contentType) && looksGarbled(text)) {
      binary = 'binary';
      text = '';
    }
    return { status: res.status, type: res.type, url: res.url || url, contentType, text, truncated, binary };
  } catch (e) {
    // The abort reason is what fetch rejects with, so ask the signal which one fired.
    if (t.timedOut()) throw new WebError(`No answer within ${Math.round((opts.timeoutMs ?? 15000) / 1000)}s.`, 'timeout');
    if (opts.signal?.aborted) throw new WebError('Cancelled.', 'aborted');
    if (e instanceof WebError) throw e;
    // Same words as a refusal after connecting to a private address (search.ts), on purpose.
    let host = url;
    try {
      host = new URL(url).host;
    } catch {
      // keep the URL
    }
    throw new WebError(`Could not connect to ${host}.`, 'network');
  } finally {
    t.done();
  }
}

export function parseHtml(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html');
}

/** Plain text of an HTML fragment (search snippets carry <b>, <strong>, entities). */
export function htmlToPlain(html: string): string {
  if (!/[<&]/.test(html)) return html.replace(/\s+/g, ' ').trim();
  return (parseHtml(`<body>${html}</body>`).body.textContent ?? '').replace(/\s+/g, ' ').trim();
}
