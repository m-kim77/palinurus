// What Chrome reports about this extension's own requests (webRequest): the IP address it
// actually connected to, and where a redirect points. web_search uses it to refuse pages
// served from local or private addresses even when the name looks public (127.0.0.1.nip.io,
// a DNS name that rebinds), and to check each redirect hop before following it.
import { isPrivateIp } from './fetch';

export type NetRecord =
  | { kind: 'redirect'; url: string; redirectUrl: string; ip?: string; seq: number }
  | { kind: 'response'; url: string; ip?: string; seq: number }
  | { kind: 'error'; url: string; error: string; seq: number };

const records: NetRecord[] = [];
const waiters = new Set<() => void>();
let installed = false;
/** Every record gets the next number: a request only ever looks at records made after it started. */
let seq = 0;
/**
 * Behind an HTTP proxy every response comes from the proxy's (often private) address. Decided
 * only by the probe below, never by a page the model picked (a DNS blocker that answers
 * 127.0.0.1 for some well-known host must not switch the check off).
 */
let proxy: 'unknown' | 'direct' | 'proxied' = 'unknown';
let probeFailedAt = 0;
const PROBE_URL = 'https://www.wikipedia.org/static/favicon/wikipedia.ico';
const PROBE_TIMEOUT_MS = 4000;
const PROBE_RETRY_MS = 5 * 60 * 1000;

function api(): typeof chrome.webRequest | undefined {
  return typeof chrome !== 'undefined' ? chrome.webRequest : undefined;
}

export function netWatchAvailable(): boolean {
  return !!api()?.onResponseStarted;
}

type Unnumbered<T> = T extends unknown ? Omit<T, 'seq'> : never;

function push(r: Unnumbered<NetRecord>) {
  while (records.length > 200) records.shift();
  records.push({ ...r, seq: ++seq } as NetRecord);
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
    if (ours(d)) push({ kind: 'redirect', url: d.url, redirectUrl: d.redirectUrl, ip: d.ip });
  }, filter);
  wr.onResponseStarted.addListener((d) => {
    if (ours(d)) push({ kind: 'response', url: d.url, ip: d.ip });
  }, filter);
  wr.onErrorOccurred.addListener((d) => {
    if (ours(d)) push({ kind: 'error', url: d.url, error: d.error });
  }, filter);
}

/** Starts listening and returns a mark: pass it to waitForRecord for the request you make next. */
export function watchNetwork(): number {
  install();
  return seq;
}

/**
 * The record of the request to url that started after `mark` (a redirect or a response; an
 * error only when nothing else came), waiting up to timeoutMs because the webRequest event can
 * arrive a moment after fetch() has resolved. The record is consumed, so a second request to
 * the same URL (a redirect to itself) never sees the first one's address.
 */
export function waitForRecord(url: string, mark: number, timeoutMs = 1500): Promise<NetRecord | undefined> {
  const find = () => {
    const mine = records.filter((r) => r.url === url && r.seq > mark);
    return mine.find((r) => r.kind !== 'error') ?? mine[0];
  };
  const take = (r: NetRecord | undefined) => {
    if (r) records.splice(records.indexOf(r), 1);
    return r;
  };
  return new Promise((resolve) => {
    const hit = find();
    if (hit && hit.kind !== 'error') return resolve(take(hit));
    if (!netWatchAvailable()) return resolve(undefined);
    const done = (r: NetRecord | undefined) => {
      clearTimeout(timer);
      waiters.delete(check);
      resolve(take(r));
    };
    const check = () => {
      const r = find();
      if (r && r.kind !== 'error') done(r);
    };
    const timer = setTimeout(() => done(find()), timeoutMs);
    waiters.add(check);
  });
}

/**
 * Whether responses come through a proxy: asks Wikipedia once (a HEAD request, a few seconds at
 * most) and looks at the address it answered from. A failed probe counts as a direct
 * connection (the safe answer) and is retried after a few minutes.
 */
export async function behindProxy(signal?: AbortSignal): Promise<boolean> {
  if (proxy !== 'unknown' || Date.now() - probeFailedAt < PROBE_RETRY_MS) return proxy === 'proxied';
  const mark = watchNetwork();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    await fetch(PROBE_URL, { method: 'HEAD', credentials: 'omit', cache: 'no-store', signal: ctrl.signal });
    const r = await waitForRecord(PROBE_URL, mark);
    if (r && r.kind !== 'error' && r.ip) proxy = isPrivateIp(r.ip) ? 'proxied' : 'direct';
    else probeFailedAt = Date.now();
  } catch {
    probeFailedAt = Date.now();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
  return proxy === 'proxied';
}

export function proxyState() {
  return proxy;
}

/** For tests. */
export function resetNetWatch(state: 'unknown' | 'direct' | 'proxied' = 'unknown') {
  records.length = 0;
  proxy = state;
  probeFailedAt = 0;
}

/**
 * Behind a proxy the connected address is the proxy's, so names are looked up over DNS-over-HTTPS
 * instead: true when the name resolves to a local or private address, false when it resolves
 * to public ones only, undefined when the lookup failed.
 */
export async function resolvesPrivate(host: string, signal?: AbortSignal): Promise<boolean | undefined> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const answers: string[] = [];
    for (const type of ['A', 'AAAA']) {
      const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
        headers: { Accept: 'application/dns-json' },
        credentials: 'omit',
        cache: 'no-store',
        signal: ctrl.signal,
      });
      if (!res.ok) return undefined;
      const body = (await res.json()) as { Answer?: { type: number; data: string }[] };
      for (const a of body.Answer ?? []) if (a.type === 1 || a.type === 28) answers.push(a.data);
    }
    if (!answers.length) return undefined;
    return answers.some((ip) => isPrivateIp(ip));
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
