import { makeSitePolicy } from '../../src/lib/agent/sites';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// get_storage over the debugger. The DOMStorage domain is not open to extensions, so storage is
// read in an isolated world of each allowed frame (page scripts cannot change what it sees).

const calls: { method: string; params?: Record<string, unknown> }[] = [];
let failWorldFor = '';

vi.mock('../../src/lib/browser/debugger', () => ({
  debuggerManager: {
    onEvent: () => {},
    onDetach: () => {},
    attach: async () => {},
    send: async (_tab: number, method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === 'DOMStorage.getDOMStorageItems') throw new Error("{\"code\":-32601,\"message\":\"'DOMStorage.getDOMStorageItems' wasn't found\"}");
      if (method === 'Page.getFrameTree')
        return {
          frameTree: {
            frame: { id: 'main', url: 'https://shop.test/account' },
            childFrames: [{ frame: { id: 'pay', url: 'https://pay.test/widget' } }, { frame: { id: 'ads', url: 'https://ads.test/x' } }],
          },
        };
      if (method === 'Network.getCookies') return { cookies: [] };
      if (method === 'Page.createIsolatedWorld') {
        if (params?.frameId === failWorldFor) throw new Error('No frame for given id found');
        return { executionContextId: params?.frameId === 'main' ? 11 : 22 };
      }
      if (method === 'Runtime.evaluate') {
        const value =
          params?.contextId === 11
            ? { origin: 'https://shop.test', local: [['access_token', 'abc.def'], ['theme', 'dark']], session: [['step', '2']] }
            : { origin: 'https://pay.test', local: 'SecurityError: access denied', session: [] };
        return { result: { type: 'object', value } };
      }
      return {};
    },
  },
}));

let getStorageTool: typeof import('../../src/lib/agent/storage-tool').getStorageTool;

beforeAll(async () => {
  vi.stubGlobal('chrome', {
    debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
    tabs: { onCreated: { addListener: () => {} }, onRemoved: { addListener: () => {} }, onUpdated: { addListener: () => {} } },
    runtime: { id: 'ext' },
    storage: { local: { get: async () => ({}), set: async () => {} }, session: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: () => {} } },
  });
  ({ getStorageTool } = await import('../../src/lib/agent/storage-tool'));
});

beforeEach(() => {
  calls.length = 0;
  failWorldFor = '';
});

const browser = { tabId: 7, tab: async () => ({ url: 'https://shop.test/account' }) } as never;
const ctx = (over: object = {}) => ({ browser, folders: [], vision: false, toolGroups: { recon: true }, memo: {}, ...over }) as never;

describe('get_storage reading storage', () => {
  it('reads local and session storage in an isolated world of each allowed frame, never through DOMStorage', async () => {
    const out = await getStorageTool({ kind: 'local' }, ctx({ sites: makeSitePolicy('shop.test, pay.test', undefined) }));
    expect(calls.some((c) => c.method.startsWith('DOMStorage.'))).toBe(false);
    const worlds = calls.filter((c) => c.method === 'Page.createIsolatedWorld').map((c) => c.params?.frameId);
    expect(worlds).toEqual(['main', 'pay']);
    expect(out.error).toBeFalsy();
    expect(out.text).toMatch(/theme · \d+ chars · dark/);
    expect(out.text).toMatch(/localStorage of https:\/\/pay\.test could not be read: SecurityError/);
    expect(out.text).toMatch(/ads\.test.*left out/);
  });

  it('notes a frame whose world could not be made and still lists the others', async () => {
    failWorldFor = 'pay';
    const out = await getStorageTool({ kind: 'storage' }, ctx());
    expect(out.text).toMatch(/step · \d+ chars · 2/);
    expect(out.text).toMatch(/Storage of https:\/\/pay\.test could not be read: No frame for given id found/);
  });
});
