/**
 * The Public Suffix List (ICANN and PRIVATE sections), bundled with tldts: no network access, so it
 * works offline in the extension. Hosts under a private suffix (alice.github.io, a.ngrok.app) are
 * each their own site.
 */
import { getDomain, getPublicSuffix } from 'tldts';
import { scopeHost } from './fixed-headers';

const OPTIONS = { allowPrivateDomains: true } as const;
/** Hosts under these belong to many unrelated tenants at any depth: stricter than the list, each whole host is its own site. */
export const MULTI_TENANT_HOSTS = ['amazonaws.com', 'cloudapp.net', 'azure-api.net', 'r2.dev'] as const;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

const normal = (host: string) => host.toLowerCase().replace(/\.$/, '');
const isIpOrSingleLabel = (host: string) => !host.includes('.') || IPV4.test(host) || host.startsWith('[');

/** The registrable domain (eTLD+1) of a host; a host that is itself a public suffix stands for itself. */
export function registrableDomain(hostname: string): string {
  const host = normal(hostname);
  if (isIpOrSingleLabel(host)) return host;
  return getDomain(host, OPTIONS) ?? host;
}

/** Whether the host is itself a public suffix ("co.uk", "github.io"): many unrelated sites live under it. */
export function isPublicSuffix(hostname: string): boolean {
  const host = normal(hostname);
  if (IPV4.test(host) || host.startsWith('[') || host === 'localhost') return false;
  return getPublicSuffix(host, OPTIONS) === host;
}

/** Whether a site entry (a host, host:port or pasted address) names a public suffix rather than one site. */
export function isPublicSuffixEntry(entry: string): boolean {
  const scope = scopeHost(entry);
  if (!scope) return false;
  const host = scope.replace(/:\d+$/, '');
  return isPublicSuffix(host) || MULTI_TENANT_HOSTS.some((m) => m === host || m.endsWith(`.${host}`));
}
