/** Where a resend may go: an address the site limit allows, on the same registrable site as the request it came from. */
import { siteRefusal, type SitePolicy } from '../agent/sites';
import { registrableDomain } from '../browser/public-suffix';

/** Hosts under these belong to many unrelated tenants at any depth: each whole host is its own site, stricter than the list. */
const HOST_IS_SITE = ['amazonaws.com', 'cloudapp.net', 'azure-api.net', 'r2.dev'];

/**
 * The registrable part of a host name (eTLD+1) by the Public Suffix List, ICANN and PRIVATE
 * sections: IP addresses, localhost and single labels stand for themselves.
 */
export function registrableSite(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (HOST_IS_SITE.some((s) => host.endsWith(`.${s}`))) return host;
  return registrableDomain(host);
}

function httpUrl(raw: string): URL | string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return `the address "${raw.slice(0, 200)}" cannot be read`;
  }
  return u.protocol === 'http:' || u.protocol === 'https:' ? u : `only http and https addresses can be resent (${u.protocol})`;
}

/** Why a resend of `originalUrl` may not go to `targetUrl`, or undefined when it may. */
export function resendTargetRefusal(originalUrl: string, targetUrl: string, sites?: SitePolicy): string | undefined {
  const from = httpUrl(originalUrl);
  if (typeof from === 'string') return `Not sent: the recorded request cannot be resent: ${from}.`;
  const to = httpUrl(targetUrl);
  if (typeof to === 'string') return `Not sent: ${to}.`;
  if (sites) {
    const why = siteRefusal(to.href, sites);
    if (why) return `Not sent: ${why} A resend may only go to the allowed sites.`;
  }
  // Recorded cookies and keys must not travel in clear text.
  if (from.protocol === 'https:' && to.protocol === 'http:') return `Not sent: the request was recorded over https and would go over plain http (${to.host}), carrying its recorded headers in clear text.`;
  const fromSite = registrableSite(from.hostname);
  const toSite = registrableSite(to.hostname);
  if (fromSite !== toSite) return `Not sent: ${to.hostname} is not on the same site as the recorded request (${fromSite}). A resend may only go to the site the request was recorded on.`;
  return undefined;
}
