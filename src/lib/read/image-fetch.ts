/**
 * The rules for an image address a page chose, whenever the extension uses it (view_images, image
 * translation). A page must not use the extension to reach what it could not reach itself:
 * - only http(s), and only addresses the site limit allows (when there is one);
 * - a private-network host (loopback, RFC 1918, link-local, CGNAT, IPv6 local forms, local-only
 *   names, any spelling of these) only for a page on that same host;
 * - a public name that answered from a private address is treated as that private address;
 * - redirects are followed by hand, each new address held to the same rules before it is requested;
 *   one whose target cannot be read is not followed.
 */
import { siteRefusal, type SitePolicy } from '../agent/sites';
import { isPrivateHost, isPrivateIp } from '../web/fetch';
import { netWatchAvailable, proxyAddress, waitForRecord, watchNetwork, type NetRecord } from '../web/netwatch';

const MAX_REDIRECTS = 5;
const PRIVATE = 'on a private-network address, fetched only for a page on that same host';

/** A refusal by these rules: its message is safe to show (it names no address). */
export class ImageRefused extends Error {}

export interface ImageGuard {
  /** The page the image is on. */
  pageUrl: string;
  sites?: SitePolicy;
  signal?: AbortSignal;
}

/** What Chrome reports about the extension's own requests (web/netwatch.ts). */
export interface ImageNetWatch {
  mark: () => number;
  record: (url: string, mark: number) => Promise<NetRecord | undefined>;
  /** The address of an HTTP proxy every answer comes through, or null. */
  proxy: (signal?: AbortSignal) => Promise<string | null>;
}

/** Chrome's own reports (webRequest), when this context has them. */
export function chromeNetWatch(): ImageNetWatch | undefined {
  if (!netWatchAvailable()) return undefined;
  return { mark: watchNetwork, record: (url, mark) => waitForRecord(url, mark), proxy: (signal) => proxyAddress(signal) };
}

export interface ImageFetchDeps {
  fetch: typeof fetch;
  watch?: ImageNetWatch;
}

/** A host as compared here: lower case, without IPv6 brackets or a final dot. */
function bareHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

function hostOf(url: string): string {
  try {
    return bareHost(new URL(url).hostname);
  } catch {
    return '';
  }
}

/** Why this image address is not used, or undefined when it may be (data: URLs are decoded elsewhere). */
export function imageAddressRefusal(url: string, guard: Pick<ImageGuard, 'pageUrl' | 'sites'>): string | undefined {
  if (/^blob:/i.test(url)) return 'a blob: URL can only be read inside the page';
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return 'not a valid address';
  }
  if (!/^https?:$/.test(target.protocol)) return 'only http(s) and data: images are fetched';
  const why = guard.sites && siteRefusal(target.href, guard.sites);
  if (why) return `outside the allowed sites (${why.replace(/\.$/, '')})`;
  if (isPrivateHost(target.hostname) && bareHost(target.hostname) !== hostOf(guard.pageUrl)) return PRIVATE;
  return undefined;
}

/** After a request: a private address answered for a name of another host, and no proxy explains it. */
async function connectedRefusal(url: string, rec: NetRecord | undefined, guard: ImageGuard, watch: ImageNetWatch): Promise<string | undefined> {
  const ip = rec && rec.kind !== 'error' ? rec.ip : undefined;
  if (!ip || !isPrivateIp(ip) || hostOf(url) === hostOf(guard.pageUrl)) return undefined;
  const proxy = await watch.proxy(guard.signal).catch(() => null);
  return proxy && proxy === ip ? undefined : PRIVATE;
}

const isRedirect = (res: Response) => res.type === 'opaqueredirect';

/**
 * Fetches an image address under the rules above. `init` is used for every hop (its redirect mode
 * is always manual). A refusal throws ImageRefused; anything else is the fetch's own error.
 */
export async function guardedImageFetch(url: string, init: RequestInit, guard: ImageGuard, deps: ImageFetchDeps): Promise<Response> {
  let at = url;
  for (let hop = 0; ; hop++) {
    const refused = imageAddressRefusal(at, guard);
    if (refused) throw new ImageRefused(hop ? `it redirects, and the new address is ${refused}` : refused);
    // As Chrome writes it, so the record of this request is found under the same address.
    at = new URL(at).href;
    const mark = deps.watch?.mark() ?? 0;
    const res = await deps.fetch(at, { ...init, redirect: 'manual' });
    const rec = deps.watch ? await deps.watch.record(at, mark) : undefined;
    const late = deps.watch && (await connectedRefusal(at, rec, guard, deps.watch));
    if (late) throw new ImageRefused(hop ? `it redirects, and the new address is ${late}` : late);
    if (!isRedirect(res)) return res;
    if (rec?.kind !== 'redirect') throw new ImageRefused('it redirects elsewhere, and where to could not be checked, so it is not followed');
    if (hop >= MAX_REDIRECTS) throw new ImageRefused('it redirects too many times');
    at = new URL(rec.redirectUrl, at).href;
  }
}
