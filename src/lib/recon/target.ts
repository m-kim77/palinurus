/** Where a resend may go: an address the site limit allows, on the same registrable site as the request it came from. */
import { siteRefusal, type SitePolicy } from '../agent/sites';

/** Second-level labels under a country code that are registries, not sites ("co.uk", "go.kr"). */
const REGISTRY_SECOND_LEVEL = new Set(['co', 'com', 'net', 'org', 'gov', 'gouv', 'edu', 'ac', 'ne', 'or', 'go', 're', 'mil', 'nic', 'ltd', 'plc', 'gob', 'gen', 'idv', 'nhs', 'police', 'sch', 'info', 'biz']);
/** Shared hosts where each subdomain is someone else's site. */
const SHARED_SUFFIXES = [
  'github.io',
  'gitlab.io',
  'vercel.app',
  'netlify.app',
  'pages.dev',
  'workers.dev',
  'herokuapp.com',
  'appspot.com',
  'web.app',
  'firebaseapp.com',
  'cloudfront.net',
  'azurewebsites.net',
  'blogspot.com',
  'onrender.com',
  'fly.dev',
  'ngrok.io',
  'ngrok-free.app',
  'repl.co',
  'myshopify.com',
  'wordpress.com',
  'run.app',
  'azureedge.net',
  'blob.core.windows.net',
  'firebaseio.com',
  'surge.sh',
  'glitch.me',
  'deno.dev',
];
/** Hosts under these belong to many unrelated tenants at any depth: each whole host is its own site. */
const HOST_IS_SITE = ['amazonaws.com', 'cloudapp.net', 'azure-api.net', 'r2.dev'];

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/**
 * The registrable part of a host name (eTLD+1), from a short built-in list instead of the full
 * Public Suffix List: IP addresses, localhost and single labels stand for themselves.
 */
export function registrableSite(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (!host.includes('.') || IPV4.test(host) || host.startsWith('[')) return host;
  if (HOST_IS_SITE.some((s) => host.endsWith(`.${s}`))) return host;
  const labels = host.split('.');
  const shared = SHARED_SUFFIXES.find((s) => host.endsWith(`.${s}`));
  if (shared) return labels.slice(-(shared.split('.').length + 1)).join('.');
  const tld = labels[labels.length - 1];
  const second = labels[labels.length - 2];
  const take = labels.length > 2 && tld.length === 2 && REGISTRY_SECOND_LEVEL.has(second) ? 3 : 2;
  return labels.slice(-take).join('.');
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
