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

/** A server per URL: { redirect } answers 302, { ip, body } answers 200 from that address. */
type Route = { redirect: string; ip?: string } | { ip: string; body?: string } | { fail: true };
let routes: Record<string, Route> = {};
let requested: string[] = [];

vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
  requested.push(url);
  const r = routes[url];
  if (!r || 'fail' in r) {
    wr.onErrorOccurred.emit({ url, error: 'net::ERR_CONNECTION_REFUSED', initiator });
    throw new TypeError('Failed to fetch');
  }
  if ('redirect' in r) {
    wr.onBeforeRedirect.emit({ url, redirectUrl: r.redirect, ip: r.ip ?? '93.184.215.14', initiator });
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

  it('cannot tell behind a proxy (every answer comes from it), so it reads by name then', async () => {
    routes[PROBE] = { ip: '10.0.0.1' };
    routes['https://news.example.com/'] = { ip: '10.0.0.1' };
    const page = await readPage('https://news.example.com/');
    expect(page.text).toContain('Public text.');
    expect(requested).toContain(PROBE);
  });

  it('reads local hosts the user allowed', async () => {
    routes['http://wiki.corp.internal/start'] = { ip: '10.1.2.3' };
    await expect(readPage('http://wiki.corp.internal/start')).rejects.toThrow(/local or private/);
    const page = await readPage('http://wiki.corp.internal/start', { allowHosts: ['corp.internal'] });
    expect(page.url).toBe('http://wiki.corp.internal/start');
  });
});
