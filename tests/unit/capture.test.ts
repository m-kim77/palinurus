import { describe, expect, it, vi } from 'vitest';

const captureVisibleTab = vi.fn(async () => 'data:image/png;base64,');
vi.stubGlobal('chrome', { tabs: { captureVisibleTab } });
const { captureRect, TabNotShownError } = await import('../../src/lib/translate/pixels');

describe('screen capture of an image', () => {
  it('does not capture when the user moved to another tab meanwhile', async () => {
    await expect(captureRect(1, { x: 0, y: 0, width: 10, height: 10 }, 100, 1280, async () => false)).rejects.toBeInstanceOf(TabNotShownError);
    expect(captureVisibleTab).not.toHaveBeenCalled();
  });

  it('throws away a capture taken while the tab was being switched', async () => {
    let n = 0;
    await expect(captureRect(1, { x: 0, y: 0, width: 10, height: 10 }, 100, 1280, async () => n++ === 0)).rejects.toBeInstanceOf(TabNotShownError);
    expect(captureVisibleTab).toHaveBeenCalledTimes(1);
  });
});

describe('downloaded images', () => {
  it('are fetched again when the page now shows a picture of another size under the same address', async () => {
    const { fetchBitmap } = await import('../../src/lib/translate/pixels');
    // The server's picture, and what the HTTP cache still holds.
    let served: [number, number] = [450, 320];
    let cached: [number, number] | null = null;
    const calls: string[] = [];
    vi.stubGlobal('createImageBitmap', async (b: Blob & { dims?: [number, number] }) => ({ width: b.dims![0], height: b.dims![1], close() {} }));
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      calls.push(String(init.cache));
      const dims = init.cache === 'reload' || !cached ? served : cached;
      cached = dims;
      return { ok: true, blob: async () => Object.assign(new Blob(), { dims }) };
    });
    const url = 'https://cdn.example.com/comic.png';
    expect((await fetchBitmap(url, undefined, [450, 320], 'first-load')).width).toBe(450);
    expect((await fetchBitmap(url, undefined, [450, 320], 'first-load')).width).toBe(450);
    expect(calls).toEqual(['no-cache']);
    served = [500, 320];
    expect((await fetchBitmap(url, undefined, [500, 320], 'second-load')).width).toBe(500);
    // Kept download of the wrong size, then a cached copy of the wrong size: asked for again from the server.
    expect(calls).toEqual(['no-cache', 'no-cache', 'reload']);
  });
});

describe('image addresses the page chose, fetched for translation', () => {
  it('refuses a private-network host from a page on another host, without sending anything', async () => {
    const { fetchBitmap } = await import('../../src/lib/translate/pixels');
    const fetchFn = vi.fn(async () => ({ ok: true, type: 'basic', blob: async () => new Blob() }));
    vi.stubGlobal('fetch', fetchFn);
    for (const url of ['http://192.168.0.1/cam.jpg', 'http://localhost./admin.png', 'http://2130706433/x.png', 'http://router/x.png']) {
      await expect(fetchBitmap(url, 'https://comics.example.com/ep1', undefined, url), url).rejects.toThrow(/private-network/);
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('follows no redirect it cannot check first', async () => {
    const { fetchBitmap } = await import('../../src/lib/translate/pixels');
    const inits: RequestInit[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      inits.push(init);
      return { ok: false, status: 0, type: 'opaqueredirect', blob: async () => new Blob() };
    });
    await expect(fetchBitmap('https://cdn.example.com/moved.png', 'https://comics.example.com/ep1', undefined, 'moved')).rejects.toThrow(/redirect/);
    expect(inits[0]).toMatchObject({ redirect: 'manual', credentials: 'include' });
  });
});
