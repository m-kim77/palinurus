// @vitest-environment happy-dom
// web_search page reads with Chrome's webRequest view of the extension's own requests:
// redirects checked hop by hop, and the address actually connected to.
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = (d: any) => void;
const ev = () => {
  const ls = new Set<Listener>();
  return { addListener: (f: Listener) => ls.add(f), emit: (d: any) => ls.forEach((f) => f(d)) };
};
const wr = { onBeforeRedirect: ev(), onResponseStarted: ev(), onErrorOccurred: ev() };
vi.stubGlobal('chrome', { runtime: { id: 'testext' }, webRequest: wr });
const initiator = 'chrome-extension://testext';

const { readPage } = await import('../../src/lib/web/search');
const { resetNetWatch } = await import('../../src/lib/web/netwatch');

/** A server per URL: { redirect } answers 302, { ip, body } answers 200 from that address. A list answers in turn. */
type Route = { redirect: string; ip?: string; internal?: boolean } | { ip: string; body?: string } | { fail: true } | { silent: true };
let routes: Record<string, Route | Route[]> = {};
let requested: string[] = [];
let dns: Record<string, string[]> = {};

vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
  requested.push(url);
  const doh = /^https:\/\/cloudflare-dns\.com\/dns-query\?name=([^&]+)&type=(A|AAAA)$/.exec(url);
  if (doh) {
    const ips = (dns[decodeURIComponent(doh[1])] ?? []).filter((ip) => (doh[2] === 'A' ? !ip.includes(':') : ip.includes(':')));
    return new Response(JSON.stringify({ Answer: ips.map((data) => ({ type: doh[2] === 'A' ? 1 : 28, data })) }), { headers: { 'Content-Type': 'application/dns-json' } });
  }
  const entry = routes[url];
  const r = Array.isArray(entry) ? entry.shift() : entry;
  if (r && 'silent' in r) return new Response('<p>no webRequest event for this one</p>', { headers: { 'Content-Type': 'text/html' } });
  if (!r || 'fail' in r) {
    wr.onErrorOccurred.emit({ url, error: 'net::ERR_CONNECTION_REFUSED', initiator });
    throw new TypeError('Failed to fetch');
  }
  if ('redirect' in r) {
    // Chrome's own redirects (HSTS) report no address.
    wr.onBeforeRedirect.emit({ url, redirectUrl: r.redirect, ip: r.internal ? undefined : (r.ip ?? '93.184.215.14'), initiator });
    if (init.redirect !== 'manual') throw new Error('expected redirect: manual');
    return { type: 'opaqueredirect', status: 0, url, headers: new Headers(), body: null };
  }
  wr.onResponseStarted.emit({ url, ip: r.ip, initiator });
  return new Response(r.body ?? `<title>T</title><article><p>${'Public text. '.repeat(50)}</p></article>`, { headers: { 'Content-Type': 'text/html' } });
});

const PROBE = 'https://www.wikipedia.org/static/favicon/wikipedia.ico';

describe('reading pages with the connected address in view', () => {
  beforeEach(() => {
    resetNetWatch();
    requested = [];
    dns = {};
    routes = { [PROBE]: { ip: '185.15.59.224' } };
  });

  it('follows public redirects hop by hop', async () => {
    routes['https://pub.example.com/a'] = { redirect: 'https://www.pub.example.com/a' };
    routes['https://www.pub.example.com/a'] = { ip: '93.184.215.14' };
    const page = await readPage('https://pub.example.com/a');
    expect(page.url).toBe('https://www.pub.example.com/a');
    expect(requested).toEqual(['https://pub.example.com/a', 'https://www.pub.example.com/a']);
  });

  it('never sends a redirect hop to a local address', async () => {
    routes['https://evil.example.com/r'] = { redirect: 'http://192.168.0.1/cgi-bin/reboot' };
    await expect(readPage('https://evil.example.com/r')).rejects.toThrow(/192\.168\.0\.1 is a local or private network address/);
    expect(requested).toEqual(['https://evil.example.com/r']);
  });

  it('refuses a public name that resolves to a local address, in the words of a failed connection', async () => {
    routes['https://rebind.example.com/'] = { ip: '127.0.0.1', body: 'SECRET local data' };
    const refused = await readPage('https://rebind.example.com/').catch((e) => e.message);
    expect(refused).toBe('Could not connect to rebind.example.com.');
    // A closed port reads the same, so answers don't map open ports.
    routes['https://closed.example.com/'] = { fail: true };
    expect(await readPage('https://closed.example.com/').catch((e) => e.message)).toBe('Could not connect to closed.example.com.');
  });

  it('a redirect to the same URL is a new request with its own address (DNS rebinding)', async () => {
    routes['http://r.attacker.example.com:8080/x'] = [{ redirect: 'http://r.attacker.example.com:8080/x', ip: '93.184.215.14' }, { ip: '192.168.0.1', body: 'ROUTER ADMIN' }];
    await expect(readPage('http://r.attacker.example.com:8080/x')).rejects.toThrow('Could not connect to r.attacker.example.com:8080.');
  });

  it('refuses a page whose address Chrome did not report', async () => {
    routes['https://quiet.example.com/'] = { silent: true };
    await expect(readPage('https://quiet.example.com/')).rejects.toThrow('Could not connect to quiet.example.com.');
  });

  it('follows Chrome\'s own http→https upgrade (HSTS), which reports no address', async () => {
    routes['http://en.wikipedia.org/wiki/Python'] = { redirect: 'https://en.wikipedia.org/wiki/Python', internal: true };
    routes['https://en.wikipedia.org/wiki/Python'] = { ip: '185.15.59.224' };
    expect((await readPage('http://en.wikipedia.org/wiki/Python')).url).toBe('https://en.wikipedia.org/wiki/Python');
  });

  it('behind a proxy (every answer comes from it), looks the name up over DNS-over-HTTPS', async () => {
    routes[PROBE] = { ip: '10.0.0.1' };
    routes['https://news.example.com/'] = { ip: '10.0.0.1' };
    dns['news.example.com'] = ['93.184.215.14'];
    const page = await readPage('https://news.example.com/');
    expect(page.text).toContain('Public text.');
    expect(requested).toContain(PROBE);
    // A name that resolves to the user's network is refused, through the proxy too.
    routes['http://ollama.attacker.example.com:11434/api/tags'] = { ip: '10.0.0.1', body: '{"models":[]}' };
    dns['ollama.attacker.example.com'] = ['127.0.0.1'];
    await expect(readPage('http://ollama.attacker.example.com:11434/api/tags')).rejects.toThrow('Could not connect');
    // A name the lookup can't confirm as public (an intranet-only name, NXDOMAIN) is refused too.
    routes['https://jira.company.com/'] = { ip: '10.0.0.1', body: 'INTERNAL' };
    await expect(readPage('https://jira.company.com/')).rejects.toThrow('Could not connect');
    // A public IP address needs no lookup.
    routes['http://93.184.215.14/'] = { ip: '10.0.0.1' };
    expect((await readPage('http://93.184.215.14/')).url).toBe('http://93.184.215.14/');
  });

  it('a proxy spread over several addresses: another address asks again, then the name decides', async () => {
    routes[PROBE] = [{ ip: '10.0.0.1' }, { ip: '10.0.0.2' }];
    routes['https://www.python.org/'] = { ip: '10.0.0.2' };
    dns['www.python.org'] = ['151.101.0.223'];
    // First read: the probe sees 10.0.0.1; the page came through 10.0.0.2 → probe again → still a proxy.
    routes['https://docs.python.org/'] = { ip: '10.0.0.1' };
    dns['docs.python.org'] = ['151.101.0.223'];
    expect((await readPage('https://docs.python.org/')).url).toBe('https://docs.python.org/');
    expect((await readPage('https://www.python.org/')).url).toBe('https://www.python.org/');
  });

  it('a private address after leaving the proxy is the user\'s network', async () => {
    resetNetWatch('10.0.0.1'); // a probe a moment ago said "proxy at 10.0.0.1"
    routes[PROBE] = { ip: '185.15.59.224' }; // …now the connection is direct
    routes['http://nas.attacker.example.com:5000/'] = { ip: '192.168.0.10', body: 'NAS' };
    dns['nas.attacker.example.com'] = ['93.184.215.14'];
    await expect(readPage('http://nas.attacker.example.com:5000/')).rejects.toThrow('Could not connect');
  });

  it('a page the model picked cannot switch the proxy detection on', async () => {
    // A DNS blocker answers 127.0.0.1 for a well-known ad host; reading it must not count as "proxy".
    routes['http://adservice.google.com:11434/api/tags'] = { ip: '127.0.0.1', body: 'ollama' };
    await expect(readPage('http://adservice.google.com:11434/api/tags')).rejects.toThrow('Could not connect');
    routes['https://rebind2.example.com/'] = { ip: '127.0.0.1', body: 'local' };
    await expect(readPage('https://rebind2.example.com/')).rejects.toThrow('Could not connect');
  });

  it('reads local hosts the user allowed, on the port they named', async () => {
    routes['http://wiki.corp.internal/start'] = { ip: '10.1.2.3' };
    await expect(readPage('http://wiki.corp.internal/start')).rejects.toThrow(/local or private/);
    const page = await readPage('http://wiki.corp.internal/start', { allowHosts: ['corp.internal'] });
    expect(page.url).toBe('http://wiki.corp.internal/start');
    routes['http://localhost:3000/'] = { ip: '127.0.0.1' };
    expect((await readPage('http://localhost:3000/', { allowHosts: ['localhost:3000'] })).url).toBe('http://localhost:3000/');
    await expect(readPage('http://localhost:11434/api/tags', { allowHosts: ['localhost:3000'] })).rejects.toThrow(/local or private/);
  });

  it('does not serve a cached page once the internal host it came from is no longer allowed', async () => {
    // A public name whose page redirected into the network, read while that host was allowed.
    routes['https://go.example.com/doc'] = { redirect: 'http://wiki.corp.internal/doc' };
    routes['http://wiki.corp.internal/doc'] = { ip: '10.1.2.3' };
    expect((await readPage('https://go.example.com/doc', { allowHosts: ['corp.internal'] })).url).toBe('http://wiki.corp.internal/doc');
    await expect(readPage('https://go.example.com/doc')).rejects.toThrow(/local or private/);
    // A public name pointing at a private address, allowed by name.
    routes['https://intra.example.com/'] = { ip: '10.9.9.9' };
    expect((await readPage('https://intra.example.com/', { allowHosts: ['intra.example.com'] })).url).toBe('https://intra.example.com/');
    requested = [];
    await expect(readPage('https://intra.example.com/')).rejects.toThrow();
    expect(requested).toContain('https://intra.example.com/');
  });
});
