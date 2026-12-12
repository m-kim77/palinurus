/**
 * Where view_images gets an image's bytes. A page chooses its image URLs, so the extension must not
 * become its way to send requests it could not send itself:
 * 1. the bytes the tab already received (the recorded response, or the frame's resource copy), no request at all;
 * 2. otherwise a fetch without cookies that follows no redirect, only to an address the site limit allows,
 *    and to a private-network host only from a page on that same host;
 * 3. data: URLs are decoded here.
 */
import type { NetEntry } from '../browser/network';
import { siteRefusal, type SitePolicy } from '../agent/sites';

/** Bytes per image at most; up to 16 are held at once while the sheet is drawn. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_MB = MAX_IMAGE_BYTES / 1024 / 1024;
const FETCH_TIMEOUT_MS = 10_000;

export interface ImageSourceContext {
  tabId: number;
  tabUrl: string;
  sites?: SitePolicy;
  signal?: AbortSignal;
}

export interface ImageSourceDeps {
  /** The tab's recorded requests (networkLog.entries). */
  entries: readonly NetEntry[];
  /** A DevTools-protocol command for the tab (debuggerManager.send). */
  send: (tabId: number, method: string, params?: object) => Promise<unknown>;
  fetch: typeof fetch;
}

const IPV4_PRIVATE = [/^127\./, /^10\./, /^192\.168\./, /^169\.254\./, /^172\.(1[6-9]|2\d|3[01])\./, /^0\./];

/** Loopback, private, link-local and local-only names: hosts a web page should not reach through the extension. */
export function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h.startsWith('[')) return true;
  if (h === 'localhost' || /\.(localhost|local|internal)$/.test(h)) return true;
  return /^\d+\.\d+\.\d+\.\d+$/.test(h) && IPV4_PRIVATE.some((re) => re.test(h));
}

/** Why a fetch of this image is not made, or undefined when it may be (cookies are never sent either way). */
export function fallbackRefusal(url: string, ctx: Pick<ImageSourceContext, 'tabUrl' | 'sites'>): string | undefined {
  if (/^blob:/i.test(url)) return 'a blob: URL can only be read inside the page';
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return 'not a valid address';
  }
  if (!/^https?:$/.test(target.protocol)) return 'only http(s) and data: images are fetched';
  const why = ctx.sites && siteRefusal(url, ctx.sites);
  if (why) return `outside the allowed sites (${why.replace(/\.$/, '')})`;
  const tabHost = safeHost(ctx.tabUrl);
  if (isPrivateHost(target.hostname) && target.hostname !== tabHost) return 'on a private-network address, fetched only for a page on that same host';
  return undefined;
}

function safeHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function tooLarge(): Error {
  return new Error(`larger than ${MAX_MB} MB`);
}

function bytesToBlob(body: string, base64: boolean, type: string): Blob {
  if (!base64) return new Blob([body], { type });
  const bin = atob(body);
  if (bin.length > MAX_IMAGE_BYTES) throw tooLarge();
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type });
}

function decodeDataUrl(url: string): Blob {
  const comma = url.indexOf(',');
  if (comma < 0) throw new Error('not a valid data: URL');
  const head = url.slice(5, comma);
  const body = url.slice(comma + 1);
  const type = head.split(';')[0] || 'application/octet-stream';
  if (/;base64$/i.test(head)) return bytesToBlob(body, true, type);
  const text = decodeURIComponent(body);
  if (text.length > MAX_IMAGE_BYTES) throw tooLarge();
  return new Blob([text], { type });
}

interface FrameTree {
  frame: { id: string };
  resources?: { url: string; mimeType?: string; failed?: boolean; canceled?: boolean }[];
  childFrames?: FrameTree[];
}

function findResource(tree: FrameTree, url: string): { frameId: string; mimeType: string } | undefined {
  const hit = tree.resources?.find((r) => r.url === url && !r.failed && !r.canceled);
  if (hit) return { frameId: tree.frame.id, mimeType: hit.mimeType ?? '' };
  for (const child of tree.childFrames ?? []) {
    const found = findResource(child, url);
    if (found) return found;
  }
  return undefined;
}

/** The bytes the tab already has for this URL, or undefined. Makes no request. */
async function cachedBytes(url: string, ctx: ImageSourceContext, deps: ImageSourceDeps): Promise<Blob | undefined> {
  const recorded = [...deps.entries].reverse().find((e) => e.tabId === ctx.tabId && e.url === url && !e.redirectedTo && (e.status ?? 0) >= 200 && (e.status ?? 0) < 300);
  if (recorded) {
    const r = (await deps.send(ctx.tabId, 'Network.getResponseBody', { requestId: recorded.requestId }).catch(() => undefined)) as { body: string; base64Encoded: boolean } | undefined;
    if (r) return bytesToBlob(r.body, r.base64Encoded, recorded.mimeType ?? '');
  }
  const tree = (await deps.send(ctx.tabId, 'Page.getResourceTree').catch(() => undefined)) as { frameTree: FrameTree } | undefined;
  const res = tree && findResource(tree.frameTree, url);
  if (!res) return undefined;
  const c = (await deps.send(ctx.tabId, 'Page.getResourceContent', { frameId: res.frameId, url }).catch(() => undefined)) as { content: string; base64Encoded: boolean } | undefined;
  return c ? bytesToBlob(c.content, c.base64Encoded, res.mimeType) : undefined;
}

/** A response body read up to the cap; a larger one is refused without reading the rest. */
async function readCapped(res: Response): Promise<Blob> {
  if (Number(res.headers.get('content-length')) > MAX_IMAGE_BYTES) throw tooLarge();
  if (!res.body) return res.blob();
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_IMAGE_BYTES) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    parts.push(value);
  }
  return new Blob(parts as BlobPart[], { type: res.headers.get('content-type') ?? '' });
}

async function fetchWithoutCookies(url: string, ctx: ImageSourceContext, deps: ImageSourceDeps): Promise<Blob> {
  const refused = fallbackRefusal(url, ctx);
  if (refused) throw new Error(refused);
  // Details of a failure on another site would tell a page what lies behind the user's browser.
  const detail = sameOrigin(url, ctx.tabUrl);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  const stop = () => ctrl.abort();
  ctx.signal?.addEventListener('abort', stop);
  try {
    const res = await deps.fetch(url, { credentials: 'omit', redirect: 'manual', signal: ctrl.signal });
    if (res.type === 'opaqueredirect') throw new Error('it redirects elsewhere, which is not followed');
    if (!res.ok) throw new Error(detail ? `HTTP ${res.status}` : 'the request failed');
    return await readCapped(res);
  } catch (e) {
    if (ctx.signal?.aborted) throw new Error('stopped');
    if (e instanceof Error && /^(it redirects|HTTP \d|the request failed|larger than)/.test(e.message)) throw e;
    throw new Error(detail && ctrl.signal.aborted ? `no answer within ${FETCH_TIMEOUT_MS / 1000} s` : 'the request failed');
  } finally {
    clearTimeout(timer);
    ctx.signal?.removeEventListener('abort', stop);
  }
}

export async function loadImageBytes(url: string, ctx: ImageSourceContext, deps: ImageSourceDeps): Promise<Blob> {
  if (ctx.signal?.aborted) throw new Error('stopped');
  if (/^data:/i.test(url)) return decodeDataUrl(url);
  return (await cachedBytes(url, ctx, deps)) ?? (await fetchWithoutCookies(url, ctx, deps));
}
