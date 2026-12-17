import { afterEach, describe, expect, it, vi } from 'vitest';
import { readOnlyAll } from '../../src/lib/files/rights';
import { setLang } from '../../src/lib/i18n';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, sendCommand: async () => ({}), attach: async () => {} },
  tabs: { onCreated: { addListener: () => {} }, onUpdated: { addListener: () => {}, removeListener: () => {} }, onRemoved: { addListener: () => {}, removeListener: () => {} }, onReplaced: { addListener: () => {}, removeListener: () => {} } },
  scripting: { executeScript: async () => [{ result: undefined }] },
});
const { loadImageBytes, MAX_IMAGE_BYTES } = await import('../../src/lib/read/image-source');
const { executeTool } = await import('../../src/lib/agent/tools');
type NetEntry = import('../../src/lib/browser/network').NetEntry;

setLang('en');

/** Size caps are checked before the bytes are copied, decoded or read, not after. */
const TAB = 'https://shop.example.com/list';
const URL_A = 'https://shop.example.com/a.png';
const OVER = MAX_IMAGE_BYTES + 1024;

function entry(over: Partial<NetEntry> = {}): NetEntry {
  return { key: 'r1', requestId: 'r1', tabId: 3, method: 'GET', url: URL_A, resourceType: 'Image', startedAt: 0, requestHeaders: {}, status: 200, mimeType: 'image/png', ...over };
}

function deps(body: { body: string; base64Encoded: boolean } | undefined, entries: NetEntry[] = [entry()], tree: object = { frame: { id: 'F' }, resources: [] }) {
  const send = vi.fn(async (_tab: number, method: string) => {
    if (method === 'Network.getResponseBody') return body;
    if (method === 'Page.getResourceTree') return { frameTree: tree };
    if (method === 'Page.getResourceContent') return { content: 'x'.repeat(OVER), base64Encoded: false };
    throw new Error(`unexpected ${method}`);
  });
  return { entries, send, fetch: vi.fn(async () => new Response(new Uint8Array(4))) };
}

afterEach(() => vi.restoreAllMocks());

describe('image byte caps come before the copy', () => {
  it('does not ask for a recorded body the network log already knows is over the cap', async () => {
    const d = deps({ body: '', base64Encoded: true }, [entry({ encodedSize: MAX_IMAGE_BYTES * 2 })]);
    await expect(loadImageBytes(URL_A, { tabId: 3, tabUrl: TAB }, d)).rejects.toThrow(/larger than 5 MB/);
    expect(d.send).not.toHaveBeenCalledWith(3, 'Network.getResponseBody', expect.anything());
  });

  it('refuses a base64 body over the cap before decoding it', async () => {
    const atob = vi.spyOn(globalThis, 'atob');
    const d = deps({ body: 'A'.repeat(Math.ceil((OVER * 4) / 3)), base64Encoded: true });
    await expect(loadImageBytes(URL_A, { tabId: 3, tabUrl: TAB }, d)).rejects.toThrow(/larger than 5 MB/);
    expect(atob).not.toHaveBeenCalled();
  });

  it('refuses a plain-text recorded body over the cap too', async () => {
    const d = deps({ body: '<svg>'.padEnd(OVER, ' '), base64Encoded: false });
    await expect(loadImageBytes(URL_A, { tabId: 3, tabUrl: TAB }, d)).rejects.toThrow(/larger than 5 MB/);
  });

  it("does not ask for a frame's resource copy whose size is known to be over the cap", async () => {
    const tree = { frame: { id: 'F' }, resources: [{ url: URL_A, mimeType: 'image/svg+xml', contentSize: OVER }] };
    const d = deps(undefined, [], tree);
    await expect(loadImageBytes(URL_A, { tabId: 3, tabUrl: TAB }, d)).rejects.toThrow(/larger than 5 MB/);
    expect(d.send).not.toHaveBeenCalledWith(3, 'Page.getResourceContent', expect.anything());
  });

  it('refuses a data: URL over the cap before decoding it', async () => {
    const decode = vi.spyOn(globalThis, 'decodeURIComponent');
    const atob = vi.spyOn(globalThis, 'atob');
    await expect(loadImageBytes(`data:image/svg+xml,${'%20'.repeat(OVER)}`, { tabId: 3, tabUrl: TAB }, deps(undefined))).rejects.toThrow(/larger than 5 MB/);
    expect(decode).not.toHaveBeenCalled();
    await expect(loadImageBytes(`data:image/png;base64,${'A'.repeat(Math.ceil((OVER * 4) / 3))}`, { tabId: 3, tabUrl: TAB }, deps(undefined))).rejects.toThrow(/larger than 5 MB/);
    expect(atob).not.toHaveBeenCalled();
  });

  it('still decodes a percent-encoded data: URL under the cap whose text is longer than the cap', async () => {
    // Three characters per byte: the text is over the cap, the bytes are not.
    const n = Math.floor(MAX_IMAGE_BYTES / 2);
    const blob = await loadImageBytes(`data:image/svg+xml,${'%20'.repeat(n)}`, { tabId: 3, tabUrl: TAB }, deps(undefined));
    expect(blob.size).toBe(n);
  });

  it('caps a response that has no body stream', async () => {
    const big = new Response(new Uint8Array(OVER));
    Object.defineProperty(big, 'body', { value: null });
    const d = { entries: [], send: vi.fn(async () => undefined), fetch: vi.fn(async () => big) };
    await expect(loadImageBytes(URL_A, { tabId: 3, tabUrl: TAB }, d)).rejects.toThrow(/larger than 5 MB/);
  });
});

describe('read_file on a large image', () => {
  it('refuses it by its size before reading it', async () => {
    const big = new File([new Uint8Array(OVER)], 'huge.png', { type: 'image/png' });
    const folders = [{ id: 'm', name: 'pics', kind: 'memory' as const, files: new Map([['huge.png', big]]), permission: 'granted' as const, addedAt: 1 }];
    const r = await executeTool('read_file', { path: 'pics/huge.png' }, { browser: {} as never, folderRights: readOnlyAll(() => folders), vision: true });
    expect(r.error).toBe(true);
    expect(r.images).toBeUndefined();
    expect(r.text).toMatch(/too large to attach/);
  });
});
