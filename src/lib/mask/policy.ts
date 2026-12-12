/**
 * Whether data may be shown unmasked: decided from the address the data itself came from (a request's
 * URL, a frame's or script's own URL, a WebSocket's URL), never from the tab's.
 */
import { scopeHost } from '../browser/fixed-headers';
import { isPublicSuffixEntry, MULTI_TENANT_HOSTS, registrableDomain } from '../browser/public-suffix';

export type MaskFn = (s: string) => string;

export interface MaskContext {
  /** Sites the user opened up (Settings → rawRequestSites). Only the user changes this list. */
  readonly rawSites: readonly string[];
  /** Typed secrets and vault values: hidden always, raw or not. */
  readonly mask?: MaskFn;
}

export interface MaskPolicy {
  /** Credential-like values are shown as recorded. Typed and vault secrets are still hidden. */
  readonly raw: boolean;
  readonly mask: MaskFn;
}

export interface PolicyOptions {
  /** Sent as a saved identity (or "anonymous"): never shown raw. */
  readonly asIdentity?: boolean;
  /** Other addresses the data also came from (a resend's original request); all must be raw too. */
  readonly alsoFrom?: readonly (string | undefined)[];
}

const identity: MaskFn = (s) => s;

function parseHttp(url: string | undefined): URL | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'ws:' || u.protocol === 'wss:' ? u : undefined;
  } catch {
    return undefined;
  }
}

const isMultiTenant = (host: string) => MULTI_TENANT_HOSTS.some((m) => host === m || host.endsWith(`.${m}`));

/** One entry against one address: same host, or a subdomain within the entry's own registrable site. */
function entryMatches(entry: string, u: URL): boolean {
  if (isPublicSuffixEntry(entry)) return false;
  const site = scopeHost(entry);
  if (!site) return false;
  if (site.includes(':')) return u.host.toLowerCase() === site;
  const host = u.hostname.toLowerCase();
  if (host === site) return true;
  // A multi-tenant host is its own site at every depth: only an exact match opens it.
  if (isMultiTenant(site) || !host.endsWith(`.${site}`)) return false;
  return registrableDomain(host) === registrableDomain(site);
}

/** Whether an address is on one of the user's raw sites. */
export function isRawAddress(url: string | undefined, sites: readonly string[]): boolean {
  const u = parseHttp(url);
  return !!u && sites.some((entry) => entryMatches(entry, u));
}

export function policyFor(dataUrl: string | undefined, ctx: MaskContext, opts: PolicyOptions = {}): MaskPolicy {
  const sources = [dataUrl, ...(opts.alsoFrom ?? [])];
  const raw = !opts.asIdentity && sources.every((u) => isRawAddress(u, ctx.rawSites));
  return { raw, mask: ctx.mask ?? identity };
}

/** The policy for data whose origin is not known: masked. */
export function maskedPolicy(ctx: Pick<MaskContext, 'mask'>): MaskPolicy {
  return { raw: false, mask: ctx.mask ?? identity };
}

/** Values as recorded: only for the user's own Developer tools view with "Hide secrets" off, never for a model. */
export const USER_UNMASKED: MaskPolicy = { raw: true, mask: identity };
