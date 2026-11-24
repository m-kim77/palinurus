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
let proxyIp: string | null = null;
let probedAt = -Infinity;
const PROBE_URL = 'https://www.wikipedia.org/static/favicon/wikipedia.ico';
const PROBE_TIMEOUT_MS = 4000;
const PROBE_TTL_MS = 5 * 60 * 1000;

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
 * The proxy's address when responses come through an HTTP proxy at a private address (Burp,
 * mitmproxy, an office proxy), or null for a direct connection. Found by asking Wikipedia (a
 * HEAD request, a few seconds at most) and looking at the address that answered; the answer
 * is kept for a few minutes, so leaving or joining a proxy is noticed. A failed probe counts
 * as a direct connection, the safe answer: private addresses are then refused.
 */
export async function proxyAddress(signal?: AbortSignal, fresh = false): Promise<string | null> {
  if (!fresh && Date.now() - probedAt < PROBE_TTL_MS) return proxyIp;
  const mark = watchNetwork();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  proxyIp = null;
  try {
    await fetch(PROBE_URL, { method: 'HEAD', credentials: 'omit', cache: 'no-store', signal: ctrl.signal });
    const r = await waitForRecord(PROBE_URL, mark);
    if (r && r.kind !== 'error' && r.ip && isPrivateIp(r.ip)) proxyIp = r.ip;
  } catch {
    // offline or blocked: direct
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    probedAt = Date.now();
  }
  return proxyIp;
}

/** The last probe's answer while it is fresh: the proxy's address, null (direct) or undefined (not known). */
export function knownProxy(): string | null | undefined {
  return Date.now() - probedAt < PROBE_TTL_MS ? proxyIp : undefined;
}

/** For tests: forget records; optionally pretend a probe just found this proxy address (or none). */
export function resetNetWatch(proxy?: string | null) {
  records.length = 0;
  proxyIp = proxy ?? null;
  probedAt = proxy === undefined ? -Infinity : Date.now();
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
