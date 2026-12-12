import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  (globalThis as { chrome?: unknown }).chrome = { debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } } };
});

const { fallbackRefusal, isPrivateHost, loadImageBytes } = await import('../../src/lib/read/image-source');
const { makeSitePolicy } = await import('../../src/lib/agent/sites');
type NetEntry = import('../../src/lib/browser/network').NetEntry;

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
