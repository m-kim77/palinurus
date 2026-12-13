/**
 * Where view_images gets an image's bytes. A page chooses its image URLs, so the extension must not
 * become its way to send requests it could not send itself, or to show what the site limit keeps out.
 * Every address is first held to web/guarded-fetch.ts's rules (site limit, private-network hosts), then:
 * 1. the bytes the tab already received (the recorded response, or the frame's resource copy), no request at all;
 * 2. otherwise a fetch without cookies, redirects followed by hand under the same rules;
 * 3. data: URLs are decoded here.
 */
import type { NetEntry } from '../browser/network';
import type { SitePolicy } from '../agent/sites';
import { isPrivateHost as isLocalOrPrivateHost } from '../web/fetch';
import { addressRefusal, AddressRefused, guardedFetch, type GuardNetWatch } from '../web/guarded-fetch';

/** Bytes per image at most; up to 16 are held at once while the sheet is drawn. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_MB = MAX_IMAGE_BYTES / 1024 / 1024;
const FETCH_TIMEOUT_MS = 10_000;
/** Room for response headers in a recorded request's transfer size. */
const HEADER_ALLOWANCE = 64 * 1024;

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
  /** What Chrome reports about the extension's own requests; without it, connected addresses and redirect targets are unknown. */
  watch?: GuardNetWatch;
}

/** Loopback, private, link-local and local-only names (in any spelling): hosts a web page should not reach through the extension. */
export const isPrivateHost = isLocalOrPrivateHost;

/** Why this image is not used, or undefined when it may be (cookies are never sent either way). */
export function fallbackRefusal(url: string, ctx: Pick<ImageSourceContext, 'tabUrl' | 'sites'>): string | undefined {
  if (/^blob:/i.test(url)) return 'a blob: URL can only be read inside the page';
  return addressRefusal(url, { pageUrl: ctx.tabUrl, sites: ctx.sites });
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

/** Throws when `bytes` is over the cap; every check runs before the bytes are copied or decoded. */
function checkSize(bytes: number | undefined): void {
  if ((bytes ?? 0) > MAX_IMAGE_BYTES) throw tooLarge();
}

/** The bytes a base64 text decodes to, from its length alone. */
function base64Bytes(body: string): number {
  const padding = body.endsWith('==') ? 2 : body.endsWith('=') ? 1 : 0;
  return Math.floor((body.length * 3) / 4) - padding;
}

/** The bytes a percent-encoded text decodes to: one per %XX, the UTF-8 length of anything else. */
function percentDecodedBytes(body: string): number {
  let n = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body.charCodeAt(i);
    if (c === 0x25) i += 2;
    // A surrogate pair is four bytes: two for each half.
    n += c < 0x80 ? 1 : c < 0x800 || (c >= 0xd800 && c <= 0xdfff) ? 2 : 3;
  }
  return n;
}

function bytesToBlob(body: string, base64: boolean, type: string): Blob {
  if (!base64) {
    // Every character is at least one byte; the blob's UTF-8 size settles the rest.
    checkSize(body.length);
    const blob = new Blob([body], { type });
    checkSize(blob.size);
    return blob;
  }
  checkSize(base64Bytes(body));
  const bin = atob(body);
  checkSize(bin.length);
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
  checkSize(percentDecodedBytes(body));
  return new Blob([decodeURIComponent(body)], { type });
}

interface FrameTree {
  frame: { id: string };
  resources?: { url: string; mimeType?: string; failed?: boolean; canceled?: boolean; contentSize?: number }[];
  childFrames?: FrameTree[];
}

function findResource(tree: FrameTree, url: string): { frameId: string; mimeType: string; contentSize?: number } | undefined {
  const hit = tree.resources?.find((r) => r.url === url && !r.failed && !r.canceled);
  if (hit) return { frameId: tree.frame.id, mimeType: hit.mimeType ?? '', contentSize: hit.contentSize };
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
    // What arrived over the network, headers included: well over the cap means the body is too.
    checkSize((recorded.encodedSize ?? 0) - HEADER_ALLOWANCE);
    const r = (await deps.send(ctx.tabId, 'Network.getResponseBody', { requestId: recorded.requestId }).catch(() => undefined)) as { body: string; base64Encoded: boolean } | undefined;
    if (r) return bytesToBlob(r.body, r.base64Encoded, recorded.mimeType ?? '');
  }
  const tree = (await deps.send(ctx.tabId, 'Page.getResourceTree').catch(() => undefined)) as { frameTree: FrameTree } | undefined;
  const res = tree && findResource(tree.frameTree, url);
  if (!res) return undefined;
  checkSize(res.contentSize);
  const c = (await deps.send(ctx.tabId, 'Page.getResourceContent', { frameId: res.frameId, url }).catch(() => undefined)) as { content: string; base64Encoded: boolean } | undefined;
  return c ? bytesToBlob(c.content, c.base64Encoded, res.mimeType) : undefined;
}

/** A response body read up to the cap; a larger one is refused without reading the rest. */
async function readCapped(res: Response): Promise<Blob> {
  checkSize(Number(res.headers.get('content-length')) || 0);
  if (!res.body) {
    // No stream: nothing was sent to read, so the size check after is not one after a large copy.
    const blob = await res.blob();
    checkSize(blob.size);
    return blob;
  }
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
  // Details of a failure on another site would tell a page what lies behind the user's browser.
  const detail = sameOrigin(url, ctx.tabUrl);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  const stop = () => ctrl.abort();
  ctx.signal?.addEventListener('abort', stop);
  try {
    // no-store: a real request, so Chrome reports the address that answered.
    const init: RequestInit = { credentials: 'omit', cache: 'no-store', signal: ctrl.signal };
    const res = await guardedFetch(url, init, { pageUrl: ctx.tabUrl, sites: ctx.sites, signal: ctx.signal }, deps);
    if (!res.ok) throw new Error(detail ? `HTTP ${res.status}` : 'the request failed');
    return await readCapped(res);
  } catch (e) {
    if (ctx.signal?.aborted) throw new Error('stopped');
    if (e instanceof AddressRefused) throw e;
    if (e instanceof Error && /^(HTTP \d|the request failed|larger than)/.test(e.message)) throw e;
    throw new Error(detail && ctrl.signal.aborted ? `no answer within ${FETCH_TIMEOUT_MS / 1000} s` : 'the request failed');
  } finally {
    clearTimeout(timer);
    ctx.signal?.removeEventListener('abort', stop);
  }
}

export async function loadImageBytes(url: string, ctx: ImageSourceContext, deps: ImageSourceDeps): Promise<Blob> {
  if (ctx.signal?.aborted) throw new Error('stopped');
  if (/^data:/i.test(url)) return decodeDataUrl(url);
  // The image's own address, also for bytes the tab already has: the site limit keeps them out too.
  const refused = fallbackRefusal(url, ctx);
  if (refused) throw new AddressRefused(refused);
  return (await cachedBytes(url, ctx, deps)) ?? (await fetchWithoutCookies(url, ctx, deps));
}
