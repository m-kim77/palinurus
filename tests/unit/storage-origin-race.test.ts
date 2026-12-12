import { makeSitePolicy } from '../../src/lib/agent/sites';
import { beforeAll, describe, expect, it, vi } from 'vitest';

// D7: a frame that navigates to another origin between the frame-tree read and the storage read
// must not be shown under the earlier origin's policy (raw or allowed).

vi.mock('../../src/lib/browser/debugger', () => ({
  debuggerManager: {
    onEvent: () => {},
    onDetach: () => {},
    attach: async () => {},
    send: async (_tab: number, method: string, params?: Record<string, unknown>) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: 'https://shop.test/' }, childFrames: [{ frame: { id: 'pay', url: 'https://raw.test/widget' } }] } };
      if (method === 'Network.getCookies') return { cookies: [] };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: params?.frameId === 'main' ? 11 : 22 };
      if (method === 'Runtime.evaluate') {
        // The pay frame has meanwhile gone to evil.test: the storage read sees evil.test's values.
        const value = params?.contextId === 11 ? { origin: 'https://shop.test', local: [], session: [] } : { origin: 'https://evil.test', local: [['access_token', 'EVILVALUE123456']], session: [] };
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

const browser = { tabId: 7, tab: async () => ({ url: 'https://shop.test/' }) } as never;
const ctx = (over: object = {}) => ({ browser, folders: [], vision: false, toolGroups: { recon: true }, memo: {}, ...over }) as never;

describe('get_storage when a frame navigates during the read', () => {
  it('labels and masks the values by the origin they were read from, not the earlier raw origin', async () => {
    const out = await getStorageTool({ kind: 'local' }, ctx({ rawRequestSites: ['raw.test'] }));
    expect(out.text).not.toContain('EVILVALUE123456');
    expect(out.text).not.toMatch(/localStorage of https:\/\/raw\.test/);
  });

  it('leaves out values of an origin the site limit refuses', async () => {
    const out = await getStorageTool({ kind: 'local' }, ctx({ sites: makeSitePolicy('shop.test, raw.test', undefined) }));
    expect(out.text).not.toMatch(/access_token/);
    expect(out.text).toMatch(/evil\.test.*left out/);
  });
});
