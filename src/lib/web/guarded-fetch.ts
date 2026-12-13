/**
 * The rules for an address a page chose, whenever the extension requests it (view_images, image
 * translation, check_links). A page must not use the extension to reach what it could not reach itself:
 * - only http(s), and only addresses the site limit allows (when there is one);
 * - a private-network host (loopback, RFC 1918, link-local, CGNAT, IPv6 local forms, local-only
 *   names, any spelling of these) only for a page on that same host;
 * - a public name that answered from a private address is treated as that private address, and its
 *   site is remembered: later requests to any of its names are refused before they are sent (the
 *   first one cannot be: an extension learns the address only once Chrome has connected);
 * - an answer Chrome reported no address for is not used (Chrome's own upgrade to https excepted);
 * - redirects are followed by hand, each new address held to the same rules before it is requested;
 *   one whose target cannot be read is not followed.
 */
import { siteRefusal, type SitePolicy } from '../agent/sites';
import { MULTI_TENANT_HOSTS, registrableDomain } from '../browser/public-suffix';
import { isPrivateHost, isPrivateIp } from './fetch';
import { netWatchAvailable, proxyAddress, waitForRecord, watchNetwork, type NetRecord } from './netwatch';

const MAX_REDIRECTS = 5;
const PRIVATE = 'on a private-network address, fetched only for a page on that same host';
const UNCHECKED = 'the address that answered could not be checked';
/** Sites remembered at most; the oldest is forgotten first. */
const MAX_REMEMBERED = 500;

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

/** The site a host belongs to: its registrable domain, or the whole host under a shared cloud host. */
function siteOfHost(host: string): string {
  const shared = MULTI_TENANT_HOSTS.some((d) => host === d || host.endsWith(`.${d}`));
  return shared ? host : registrableDomain(host);
}

/** Sites one of whose names answered from a private address (in this context, until it ends). */
const answeredPrivate = new Set<string>();

function rememberPrivate(host: string): void {
  answeredPrivate.delete(siteOfHost(host));
  answeredPrivate.add(siteOfHost(host));
  if (answeredPrivate.size > MAX_REMEMBERED) answeredPrivate.delete(answeredPrivate.values().next().value as string);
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
  const host = bareHost(target.hostname);
  if (host === hostOf(guard.pageUrl)) return undefined;
  if (isPrivateHost(host) || answeredPrivate.has(siteOfHost(host))) return PRIVATE;
  return undefined;
}

const isRedirect = (res: Response) => res.type === 'opaqueredirect';

/**
 * After a request to a name of another host: Chrome reported no address for the answer, or a
 * private one that no proxy explains. A redirect without an address is Chrome's own (an HSTS
 * upgrade): no server answered it, and where it leads is checked as the next hop.
 */
async function connectedRefusal(url: string, res: Response, rec: NetRecord | undefined, guard: AddressGuard, watch: GuardNetWatch): Promise<string | undefined> {
  if (hostOf(url) === hostOf(guard.pageUrl)) return undefined;
  const ip = rec && rec.kind !== 'error' ? rec.ip : undefined;
  if (!ip) return isRedirect(res) && rec?.kind === 'redirect' ? undefined : UNCHECKED;
  if (!isPrivateIp(ip)) return undefined;
  const proxy = await watch.proxy(guard.signal).catch(() => null);
  if (proxy && proxy === ip) return undefined;
  rememberPrivate(hostOf(url));
  return PRIVATE;
}

/**
 * Fetches an address under the rules above. `init` is used for every hop (its redirect mode is
 * always manual). A refusal throws AddressRefused; anything else is the fetch's own error. Without
 * `deps.watch` (a context with no webRequest) answers and redirect targets cannot be checked:
 * answers are used as they come, redirects are not followed.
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
    const late = deps.watch && (await connectedRefusal(at, res, rec, guard, deps.watch));
    if (late) throw new AddressRefused(hop ? `it redirects, and the new address is ${late}` : late);
    if (!isRedirect(res)) return res;
    if (rec?.kind !== 'redirect') throw new AddressRefused('it redirects elsewhere, and where to could not be checked, so it is not followed');
    if (hop >= MAX_REDIRECTS) throw new AddressRefused('it redirects too many times');
    at = new URL(rec.redirectUrl, at).href;
  }
}
