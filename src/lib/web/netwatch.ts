// What Chrome reports about this extension's own requests (webRequest): the IP address it
// actually connected to, and where a redirect points. web_search uses it to refuse pages
// served from local or private addresses even when the name looks public (127.0.0.1.nip.io,
// a DNS name that rebinds), and to check each redirect hop before following it.
import { isPrivateIp } from './fetch';

export type NetRecord =
  | { kind: 'redirect'; url: string; redirectUrl: string; ip?: string; at: number }
  | { kind: 'response'; url: string; ip?: string; at: number }
  | { kind: 'error'; url: string; error: string; at: number };

const records: NetRecord[] = [];
const waiters = new Set<() => void>();
let installed = false;
/** Behind an HTTP proxy every response comes from the proxy's (often private) address. */
let proxy: 'unknown' | 'direct' | 'proxied' = 'unknown';

/** Hosts that are certainly public: if they answer from a private address, there is a proxy. */
const PUBLIC_PROBE = /(^|\.)(wikipedia\.org|duckduckgo\.com|bing\.com|google\.com|brave\.com)$/;

function api(): typeof chrome.webRequest | undefined {
  return typeof chrome !== 'undefined' ? chrome.webRequest : undefined;
}

export function netWatchAvailable(): boolean {
  return !!api()?.onResponseStarted;
}

function push(r: NetRecord) {
  const cutoff = Date.now() - 60_000;
  while (records.length && records[0].at < cutoff) records.shift();
  records.push(r);
  if ('ip' in r && r.ip) {
    try {
      if (PUBLIC_PROBE.test(new URL(r.url).hostname)) proxy = isPrivateIp(r.ip) ? 'proxied' : 'direct';
    } catch {
      // ignore
    }
  }
  for (const w of [...waiters]) w();
}

function ours(d: { initiator?: string }) {
  return !d.initiator || d.initiator === `chrome-extension://${chrome.runtime.id}`;
}

function install() {
  const wr = api();
  if (installed || !wr?.onResponseStarted) return;
  installed = true;
  const filter = { urls: ['<all_urls>'], types: ['xmlhttprequest' as chrome.webRequest.ResourceType] };
  wr.onBeforeRedirect.addListener((d) => {
    if (ours(d)) push({ kind: 'redirect', url: d.url, redirectUrl: d.redirectUrl, ip: d.ip, at: Date.now() });
  }, filter);
  wr.onResponseStarted.addListener((d) => {
    if (ours(d)) push({ kind: 'response', url: d.url, ip: d.ip, at: Date.now() });
  }, filter);
  wr.onErrorOccurred.addListener((d) => {
    if (ours(d)) push({ kind: 'error', url: d.url, error: d.error, at: Date.now() });
  }, filter);
}

/** Starts listening; call before making the request whose record you want. */
export function watchNetwork() {
  install();
}

/**
 * The first record for url made at or after `since`, waiting up to timeoutMs: the webRequest
 * event can arrive a moment after fetch() has resolved.
 */
export function waitForRecord(url: string, since: number, timeoutMs = 1500): Promise<NetRecord | undefined> {
  const find = () => records.find((r) => r.url === url && r.at >= since && (r.kind !== 'error' || !records.some((x) => x !== r && x.url === url && x.at >= since && x.kind !== 'error')));
  return new Promise((resolve) => {
    const hit = find();
    if (hit || !netWatchAvailable()) return resolve(hit);
    const done = (r: NetRecord | undefined) => {
      clearTimeout(timer);
      waiters.delete(check);
      resolve(r);
    };
    const check = () => {
      const r = find();
      if (r) done(r);
    };
    const timer = setTimeout(() => done(find()), timeoutMs);
    waiters.add(check);
  });
}

/**
 * Whether responses come through a proxy. Unknown until a well-known public site has answered;
 * then asks Wikipedia once (a HEAD request) and looks at the address it answered from.
 */
export async function behindProxy(signal?: AbortSignal): Promise<boolean> {
  if (proxy !== 'unknown') return proxy === 'proxied';
  install();
  const url = 'https://www.wikipedia.org/static/favicon/wikipedia.ico';
  const since = Date.now();
  try {
    await fetch(url, { method: 'HEAD', credentials: 'omit', cache: 'no-store', signal });
    const r = await waitForRecord(url, since);
    if (r && 'ip' in r && r.ip) proxy = isPrivateIp(r.ip) ? 'proxied' : 'direct';
  } catch {
    // Offline or blocked: assume a direct connection (the safe answer for the caller).
  }
  return proxy === 'proxied';
}

/** For tests. */
export function resetNetWatch(state: 'unknown' | 'direct' | 'proxied' = 'unknown') {
  records.length = 0;
  proxy = state;
}
