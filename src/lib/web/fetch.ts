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

/** Names that only resolve inside a home or office network. */
const LOCAL_SUFFIX = /(^|\.)(localhost|local|internal|intranet|lan|home|corp|home\.arpa)$/i;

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
  return LOCAL_SUFFIX.test(h);
}

/**
 * A URL the model gave: adds https:// to a bare "example.com/page", keeps only http(s).
 * Throws WebError for anything else.
 */
export function normalizeUrl(input: string): URL {
  let s = input.trim().replace(/^<|>$/g, '');
  if (/^\/\//.test(s)) s = 'https:' + s;
  else if (!/^[a-z][a-z0-9+.-]*:/i.test(s) && /^[\w-]+(\.[\w-]+)+(:\d+)?([/?#]|$)/.test(s)) s = 'https://' + s;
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

export function assertPublic(url: URL) {
  if (isPrivateHost(url.hostname)) {
    throw new WebError(
      `${url.host} is a local or private network address; web_search only reads public websites. To look at a local page, use navigate to open it in the tab.`,
      'private',
    );
  }
}

/** The charset of a response: BOM, then the Content-Type header, then <meta>/<?xml?> in the first bytes. */
export function sniffCharset(bytes: Uint8Array, contentType: string): string {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  const header = /charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType)?.[1];
  if (header) return header;
  const head = new TextDecoder('windows-1252').decode(bytes.subarray(0, 4096));
  const meta = /<meta[^>]+charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(head)?.[1] ?? /<\?xml[^>]+encoding\s*=\s*["']([\w.:-]+)/i.exec(head)?.[1];
  return meta ?? 'utf-8';
}

export function decodeBody(bytes: Uint8Array, contentType: string): string {
  const charset = sniffCharset(bytes, contentType);
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

export interface FetchedPage {
  status: number;
  url: string;
  contentType: string;
  text: string;
  /** The body was longer than maxBytes and was cut there. */
  truncated: boolean;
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
  opts: { signal?: AbortSignal; timeoutMs?: number; maxBytes?: number; headers?: Record<string, string>; accept?: string } = {},
): Promise<FetchedPage> {
  const t = withTimeout(opts.signal, opts.timeoutMs ?? 15000);
  try {
    const res = await fetch(url, {
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'follow',
      cache: 'no-store',
      signal: t.signal,
      headers: { Accept: opts.accept ?? 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8', ...opts.headers },
    });
    const contentType = res.headers.get('content-type') ?? '';
    const { bytes, truncated } = await readLimited(res, opts.maxBytes ?? 4 * 1024 * 1024);
    return { status: res.status, url: res.url || url, contentType, text: decodeBody(bytes, contentType), truncated };
  } catch (e) {
    // The abort reason is what fetch rejects with, so ask the signal which one fired.
    if (t.timedOut()) throw new WebError(`No answer within ${Math.round((opts.timeoutMs ?? 15000) / 1000)}s.`, 'timeout');
    if (opts.signal?.aborted) throw new WebError('Cancelled.', 'aborted');
    if (e instanceof WebError) throw e;
    throw new WebError(`Could not connect (${(e as Error).message}).`, 'network');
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
