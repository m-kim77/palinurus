/**
 * The rules for an address a page chose, whenever the extension requests it (view_images, image
 * translation, check_links). A page must not use the extension to reach what it could not reach itself:
 * - only http(s), and only addresses the site limit allows (when there is one);
 * - a private-network host (loopback, RFC 1918, link-local, CGNAT, IPv6 local forms, local-only
 *   names, any spelling of these) only for a page on that same host;
 * - a public name that answered from a private address is treated as that private address;
 * - redirects are followed by hand, each new address held to the same rules before it is requested;
 *   one whose target cannot be read is not followed.
 */
import { siteRefusal, type SitePolicy } from '../agent/sites';
import { isPrivateHost, isPrivateIp } from './fetch';
import { netWatchAvailable, proxyAddress, waitForRecord, watchNetwork, type NetRecord } from './netwatch';

const MAX_REDIRECTS = 5;
const PRIVATE = 'on a private-network address, fetched only for a page on that same host';

/** A refusal by these rules: its message is safe to show (it names no address). */
export class AddressRefused extends Error {}

export interface AddressGuard {
  /** The page the address is on. */
  pageUrl: string;
  sites?: SitePolicy;
  signal?: AbortSignal;
}

/** What Chrome reports about the extension's own requests (web/netwatch.ts). */
export interface GuardNetWatch {
  mark: () => number;
  record: (url: string, mark: number) => Promise<NetRecord | undefined>;
  /** The address of an HTTP proxy every answer comes through, or null. */
  proxy: (signal?: AbortSignal) => Promise<string | null>;
}

/** Chrome's own reports (webRequest), when this context has them. */
export function chromeNetWatch(): GuardNetWatch | undefined {
  if (!netWatchAvailable()) return undefined;
  return { mark: watchNetwork, record: (url, mark) => waitForRecord(url, mark), proxy: (signal) => proxyAddress(signal) };
}

export interface GuardedFetchDeps {
  fetch: typeof fetch;
  watch?: GuardNetWatch;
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

/** Why this address is not requested, or undefined when it may be. */
export function addressRefusal(url: string, guard: Pick<AddressGuard, 'pageUrl' | 'sites'>): string | undefined {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return 'not a valid address';
  }
  if (!/^https?:$/.test(target.protocol)) return 'only http(s) addresses are fetched';
  const why = guard.sites && siteRefusal(target.href, guard.sites);
  if (why) return `outside the allowed sites (${why.replace(/\.$/, '')})`;
  if (isPrivateHost(target.hostname) && bareHost(target.hostname) !== hostOf(guard.pageUrl)) return PRIVATE;
  return undefined;
}

/** After a request: a private address answered for a name of another host, and no proxy explains it. */
async function connectedRefusal(url: string, rec: NetRecord | undefined, guard: AddressGuard, watch: GuardNetWatch): Promise<string | undefined> {
  const ip = rec && rec.kind !== 'error' ? rec.ip : undefined;
  if (!ip || !isPrivateIp(ip) || hostOf(url) === hostOf(guard.pageUrl)) return undefined;
  const proxy = await watch.proxy(guard.signal).catch(() => null);
  return proxy && proxy === ip ? undefined : PRIVATE;
}

const isRedirect = (res: Response) => res.type === 'opaqueredirect';

/**
 * Fetches an address under the rules above. `init` is used for every hop (its redirect mode is
 * always manual). A refusal throws AddressRefused; anything else is the fetch's own error.
 */
export async function guardedFetch(url: string, init: RequestInit, guard: AddressGuard, deps: GuardedFetchDeps): Promise<Response> {
  let at = url;
  for (let hop = 0; ; hop++) {
    const refused = addressRefusal(at, guard);
    if (refused) throw new AddressRefused(hop ? `it redirects, and the new address is ${refused}` : refused);
    // As Chrome writes it, so the record of this request is found under the same address.
    at = new URL(at).href;
    const mark = deps.watch?.mark() ?? 0;
    const res = await deps.fetch(at, { ...init, redirect: 'manual' });
    const rec = deps.watch ? await deps.watch.record(at, mark) : undefined;
    const late = deps.watch && (await connectedRefusal(at, rec, guard, deps.watch));
    if (late) throw new AddressRefused(hop ? `it redirects, and the new address is ${late}` : late);
    if (!isRedirect(res)) return res;
    if (rec?.kind !== 'redirect') throw new AddressRefused('it redirects elsewhere, and where to could not be checked, so it is not followed');
    if (hop >= MAX_REDIRECTS) throw new AddressRefused('it redirects too many times');
    at = new URL(rec.redirectUrl, at).href;
  }
}
