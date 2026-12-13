import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  (globalThis as { chrome?: unknown }).chrome = { debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } } };
});

const { fallbackRefusal, isPrivateHost, loadImageBytes } = await import('../../src/lib/read/image-source');
const { makeSitePolicy } = await import('../../src/lib/agent/sites');
type NetEntry = import('../../src/lib/browser/network').NetEntry;
type NetRecord = import('../../src/lib/web/netwatch').NetRecord;

const TAB = 'https://shop.example.com/list';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
const b64 = btoa(String.fromCharCode(...PNG));

function entry(url: string, status = 200): NetEntry {
  return { key: 'r1', requestId: 'r1', tabId: 3, method: 'GET', url, resourceType: 'Image', startedAt: 0, requestHeaders: {}, status, mimeType: 'image/png' };
}

function deps(over: Partial<Parameters<typeof loadImageBytes>[2]> = {}) {
  const fetchFn = vi.fn(async () => new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } }));
  const send = vi.fn(async (_tab: number, method: string) => {
    if (method === 'Network.getResponseBody') return { body: b64, base64Encoded: true };
    if (method === 'Page.getResourceTree') return { frameTree: { frame: { id: 'F' }, resources: [] } };
    throw new Error(`unexpected ${method}`);
  });
  return { entries: [] as NetEntry[], send, fetch: fetchFn, ...over };
}

describe('which images view_images may fetch when the tab has no copy', () => {
  it('knows private-network hosts', () => {
    for (const h of ['localhost', 'app.localhost', '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.9.9', '192.168.1.1', '169.254.169.254', '0.0.0.0', '[::1]', 'printer.local', 'db.internal']) expect(isPrivateHost(h)).toBe(true);
    for (const h of ['example.com', '8.8.8.8', '172.32.0.1', '11.0.0.1']) expect(isPrivateHost(h)).toBe(false);
  });

  it('refuses addresses outside the site limit, private hosts of another origin, and non-web schemes', () => {
    const sites = makeSitePolicy('shop.example.com\ncdn.example.com', '');
    expect(fallbackRefusal('https://cdn.example.com/a.png', { tabUrl: TAB, sites })).toBeUndefined();
    expect(fallbackRefusal('https://bank.test/transfer?to=x', { tabUrl: TAB, sites })).toMatch(/outside the allowed sites/);
    expect(fallbackRefusal('http://192.168.0.1/cam.jpg', { tabUrl: TAB })).toMatch(/private-network/);
    expect(fallbackRefusal('http://127.0.0.1:5173/logo.png', { tabUrl: 'http://127.0.0.1:5173/' })).toBeUndefined();
    expect(fallbackRefusal('blob:https://shop.example.com/1', { tabUrl: TAB })).toMatch(/blob:/);
    expect(fallbackRefusal('file:///etc/passwd', { tabUrl: TAB })).toMatch(/http/);
  });
});

describe('private hosts and the site limit on the image’s own address', () => {
  const PUBLIC_TAB = 'https://news.example.com/story';
  const host = (u: string) => new URL(u).hostname;

  it('knows the spellings of local hosts a plain list misses', () => {
    for (const u of ['http://localhost./a.png', 'http://app.localhost./a.png', 'http://100.64.0.1/a.png', 'http://router/a.png', 'http://127.0.0.1.nip.io/a.png', 'http://[::ffff:7f00:1]/a.png', 'http://[fe80::1]/a.png', 'http://[fd12::1]/a.png', 'http://2130706433/a.png', 'http://0x7f.1/a.png', 'http://017700000001/a.png', 'http://nas.lan/a.png', 'http://printer.home.arpa/a.png']) {
      expect(isPrivateHost(host(u)), u).toBe(true);
      expect(fallbackRefusal(u, { tabUrl: PUBLIC_TAB }), u).toMatch(/private-network/);
    }
    // A public IPv6 address is not a private one.
    expect(isPrivateHost('[2606:4700:4700::1111]')).toBe(false);
  });

  it('lets a page on a private host load images from that same host, however it is spelled', () => {
    expect(fallbackRefusal('http://localhost.:5173/logo.png', { tabUrl: 'http://localhost:5173/' })).toBeUndefined();
    expect(fallbackRefusal('http://localhost:9000/x.png', { tabUrl: 'http://localhost:5173/' })).toBeUndefined();
    expect(fallbackRefusal('http://127.0.0.1:5173/logo.png', { tabUrl: 'http://localhost:5173/' })).toMatch(/private-network/);
  });

  it('keeps to the site limit for an image the tab already received', async () => {
    const d = deps({ entries: [entry('https://tracker.other.test/pixel.png')] });
    await expect(loadImageBytes('https://tracker.other.test/pixel.png', { tabId: 3, tabUrl: TAB, sites: makeSitePolicy('shop.example.com', '') }, d)).rejects.toThrow(/outside the allowed sites/);
    expect(d.send).not.toHaveBeenCalled();
    expect(d.fetch).not.toHaveBeenCalled();
  });

  it('does not hand over a private host’s image the public page had loaded', async () => {
    const d = deps({ entries: [entry('http://192.168.1.1/status.png')] });
    await expect(loadImageBytes('http://192.168.1.1/status.png', { tabId: 3, tabUrl: TAB }, d)).rejects.toThrow(/private-network/);
    expect(d.send).not.toHaveBeenCalled();
  });

  /** Chrome's reports: the record given for an address, else a public address answered. */
  function watch(records: Record<string, NetRecord>, proxy: string | null = null) {
    const answered = (url: string): NetRecord => records[url] ?? { kind: 'response', url, ip: '93.184.216.34', seq: 1 };
    return { mark: vi.fn(() => 0), record: vi.fn(async (url: string) => answered(url)), proxy: vi.fn(async () => proxy) };
  }

  it('withholds an image whose public name answered from a private address', async () => {
    const url = 'https://img.rebind-one.net/a.png';
    const d = deps({ watch: watch({ [url]: { kind: 'response', url, ip: '127.0.0.1', seq: 1 } }) });
    await expect(loadImageBytes(url, { tabId: 3, tabUrl: TAB }, d)).rejects.toThrow(/private-network/);
    // Its site is remembered: the next image there is refused before it is requested.
    const again = deps({ watch: watch({}) });
    await expect(loadImageBytes('https://cdn.rebind-one.net/b.png', { tabId: 3, tabUrl: TAB }, again)).rejects.toThrow(/private-network/);
    expect(again.fetch).not.toHaveBeenCalled();
    const okUrl = 'https://img.public-one.net/a.png';
    const ok = deps({ watch: watch({ [okUrl]: { kind: 'response', url: okUrl, ip: '93.184.216.34', seq: 1 } }) });
    await expect(loadImageBytes(okUrl, { tabId: 3, tabUrl: TAB }, ok)).resolves.toBeInstanceOf(Blob);
    // Behind a proxy at a private address every answer comes from the proxy.
    const proxiedUrl = 'https://img.proxied-one.net/a.png';
    const proxied = deps({ watch: watch({ [proxiedUrl]: { kind: 'response', url: proxiedUrl, ip: '10.0.0.8', seq: 1 } }, '10.0.0.8') });
    await expect(loadImageBytes(proxiedUrl, { tabId: 3, tabUrl: TAB }, proxied)).resolves.toBeInstanceOf(Blob);
  });

  it('follows a redirect by hand, holding each address to the same rules', async () => {
    const url = 'https://cdn.example.com/r.png';
    const redirectTo = (to: string) => {
      const fetchFn = vi.fn(async (u: string) => (u === url ? Object.defineProperty(new Response(null, { status: 200 }), 'type', { value: 'opaqueredirect' }) : new Response(PNG, { status: 200 })));
      return deps({ fetch: fetchFn as unknown as typeof fetch, watch: watch({ [url]: { kind: 'redirect', url, redirectUrl: to, ip: '93.184.216.34', seq: 1 } }) });
    };
    const toLocal = redirectTo('http://127.0.0.1:8080/admin.png');
    await expect(loadImageBytes(url, { tabId: 3, tabUrl: TAB }, toLocal)).rejects.toThrow(/redirect.*private-network/);
    expect(toLocal.fetch).toHaveBeenCalledTimes(1);
    const offSite = redirectTo('https://elsewhere.example.org/x.png');
    await expect(loadImageBytes(url, { tabId: 3, tabUrl: TAB, sites: makeSitePolicy('shop.example.com\ncdn.example.com', '') }, offSite)).rejects.toThrow(/redirect.*outside the allowed sites/);
    expect(offSite.fetch).toHaveBeenCalledTimes(1);
    const fine = redirectTo('https://cdn.example.com/real.png');
    await expect(loadImageBytes(url, { tabId: 3, tabUrl: TAB }, fine)).resolves.toBeInstanceOf(Blob);
    expect(fine.fetch).toHaveBeenLastCalledWith('https://cdn.example.com/real.png', expect.objectContaining({ credentials: 'omit', redirect: 'manual' }));
  });
});

describe('loadImageBytes', () => {
  it('takes the bytes the tab already received, without a new request', async () => {
    const d = deps({ entries: [entry('https://cdn.example.com/a.png')] });
    const blob = await loadImageBytes('https://cdn.example.com/a.png', { tabId: 3, tabUrl: TAB }, d);
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(PNG);
    expect(d.send).toHaveBeenCalledWith(3, 'Network.getResponseBody', { requestId: 'r1' });
    expect(d.fetch).not.toHaveBeenCalled();
  });

  it("falls back to the frame's resource copy when the request was not recorded", async () => {
    const send = vi.fn(async (_tab: number, method: string) => {
      if (method === 'Page.getResourceTree') return { frameTree: { frame: { id: 'top' }, resources: [], childFrames: [{ frame: { id: 'child' }, resources: [{ url: 'https://cdn.example.com/b.png', mimeType: 'image/png' }] }] } };
      if (method === 'Page.getResourceContent') return { content: b64, base64Encoded: true };
      throw new Error(method);
    });
    const d = deps({ send });
    await loadImageBytes('https://cdn.example.com/b.png', { tabId: 3, tabUrl: TAB }, d);
    expect(send).toHaveBeenCalledWith(3, 'Page.getResourceContent', { frameId: 'child', url: 'https://cdn.example.com/b.png' });
    expect(d.fetch).not.toHaveBeenCalled();
  });

  it('otherwise fetches without cookies and without following redirects', async () => {
    const d = deps();
    await loadImageBytes('https://cdn.example.com/c.png', { tabId: 3, tabUrl: TAB }, d);
    expect(d.fetch).toHaveBeenCalledWith('https://cdn.example.com/c.png', expect.objectContaining({ credentials: 'omit', redirect: 'manual' }));
  });

  it('does not fetch what the site limit refuses', async () => {
    const d = deps();
    await expect(loadImageBytes('https://other.test/x.png', { tabId: 3, tabUrl: TAB, sites: makeSitePolicy('shop.example.com', '') }, d)).rejects.toThrow(/outside the allowed sites/);
    expect(d.fetch).not.toHaveBeenCalled();
  });

  it('does not use a recorded error response, and hides cross-origin failure details', async () => {
    const d = deps({ entries: [entry('https://cdn.example.com/d.png', 404)], fetch: vi.fn(async () => new Response('no', { status: 404 })) });
    await expect(loadImageBytes('https://cdn.example.com/d.png', { tabId: 3, tabUrl: TAB }, d)).rejects.toThrow(/^the request failed$/);
    expect(d.send).not.toHaveBeenCalledWith(3, 'Network.getResponseBody', expect.anything());
    const same = deps({ fetch: vi.fn(async () => new Response('no', { status: 404 })) });
    await expect(loadImageBytes('https://shop.example.com/e.png', { tabId: 3, tabUrl: TAB }, same)).rejects.toThrow('HTTP 404');
  });

  it('refuses a redirect and a body over the cap', async () => {
    const redirect = deps({ fetch: vi.fn(async () => Object.defineProperty(new Response(null, { status: 200 }), 'type', { value: 'opaqueredirect' })) });
    await expect(loadImageBytes('https://shop.example.com/r.png', { tabId: 3, tabUrl: TAB }, redirect)).rejects.toThrow(/redirect/);
    const big = deps({ fetch: vi.fn(async () => new Response(new Uint8Array(10), { headers: { 'content-length': String(6 * 1024 * 1024) } })) });
    await expect(loadImageBytes('https://shop.example.com/big.png', { tabId: 3, tabUrl: TAB }, big)).rejects.toThrow(/larger than 5 MB/);
  });

  it('decodes data: URLs locally', async () => {
    const d = deps();
    const blob = await loadImageBytes(`data:image/png;base64,${b64}`, { tabId: 3, tabUrl: TAB }, d);
    expect(blob.type).toBe('image/png');
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(PNG);
    expect(d.fetch).not.toHaveBeenCalled();
    expect(d.send).not.toHaveBeenCalled();
  });

  it('stops at once when the run was stopped', async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(loadImageBytes('https://shop.example.com/f.png', { tabId: 3, tabUrl: TAB, signal: ctrl.signal }, deps())).rejects.toThrow(/stopped/);
  });
});
