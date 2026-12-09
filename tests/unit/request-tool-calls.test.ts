import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NetEntry } from '../../src/lib/browser/network';

const mem = new Map<string, unknown>();
type Tools = typeof import('../../src/lib/agent/tools');
type Net = typeof import('../../src/lib/browser/network');
type Runs = typeof import('../../src/lib/netruns/store');
let tools: Tools;
let net: Net;
let runs: Runs;

beforeAll(async () => {
  vi.stubGlobal('chrome', {
    debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
    tabs: { onCreated: { addListener: () => {} }, onRemoved: { addListener: () => {} }, onUpdated: { addListener: () => {} } },
    runtime: { id: 'ext' },
    storage: {
      local: {
        get: async (keys?: string | string[]) => Object.fromEntries((typeof keys === 'string' ? [keys] : (keys ?? [...mem.keys()])).filter((k) => mem.has(k)).map((k) => [k, mem.get(k)])),
        set: async (items: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(items)) mem.set(k, JSON.parse(JSON.stringify(v)));
        },
        remove: async (keys: string | string[]) => {
          for (const k of typeof keys === 'string' ? [keys] : keys) mem.delete(k);
        },
      },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      onChanged: { addListener: () => {} },
    },
  });
  tools = await import('../../src/lib/agent/tools');
  net = await import('../../src/lib/browser/network');
  runs = await import('../../src/lib/netruns/store');
});

const entry = (over: Partial<NetEntry>): NetEntry => ({
  key: '7:a',
  requestId: 'a',
  tabId: 7,
  method: 'POST',
  url: 'https://staging.shop.test/api/login',
  resourceType: 'Fetch',
  startedAt: 100,
  requestHeaders: { Cookie: 'session=abc', 'Content-Type': 'application/json' },
  postData: '{"email":"a@b.test","password":"hunter2"}',
  status: 401,
  responseHeaders: { 'Content-Type': 'application/json' },
  responseBody: '{"error":"bad password"}',
  ...over,
});

const ctx = (over: object = {}) => ({ browser: { tabId: 7 } as never, folders: [], vision: false, toolGroups: { qa: true }, ...over });

beforeEach(() => {
  mem.clear();
  net.networkLog.entries.length = 0;
  net.networkLog.entries.push(entry({}), entry({ key: '7:b', requestId: 'b', method: 'GET', url: 'https://staging.shop.test/api/items', status: 200, postData: undefined, startedAt: 200 }), entry({ key: '9:c', tabId: 9, url: 'https://other.test/api/x' }));
});

describe('list_requests', () => {
  it('lists this tab only, filtered, with ids that get_request takes', async () => {
    const all = await tools.executeTool('list_requests', {}, ctx());
    expect(all.text).toContain('Requests 1-2 of 2');
    expect(all.text).not.toContain('other.test');
    const failed = await tools.executeTool('list_requests', { status: 'error' }, ctx());
    expect(failed.text).toContain('[7:a] POST 401');
    expect(failed.text).not.toContain('7:b');
  });

  it('is not offered, and refused, when the QA tools are off', async () => {
    expect(tools.getToolDefs({ folders: [], vision: false, toolGroups: { qa: false } }).map((d) => d.name)).not.toContain('list_requests');
    expect(tools.getToolDefs({ folders: [], vision: false, toolGroups: { qa: true } }).map((d) => d.name)).toEqual(expect.arrayContaining(['list_requests', 'get_request']));
    const out = await tools.executeTool('get_request', { id: '7:a' }, ctx({ toolGroups: { qa: false } }));
    expect(out.error).toBe(true);
    expect(out.text).not.toContain('bad password');
  });
});

describe('get_request', () => {
  it('returns the whole request with secrets hidden', async () => {
    const out = await tools.executeTool('get_request', { id: '[7:a]' }, ctx());
    expect(out.text).toContain('"error": "bad password"');
    expect(out.text).toContain('"email": "a@b.test"');
    expect(out.text).not.toContain('hunter2');
    expect(out.text).not.toContain('session=abc');
  });

  it('shows a site unmasked only when the user opened it up, and never a typed vault value', async () => {
    const raw = await tools.executeTool('get_request', { id: '7:a' }, ctx({ rawRequestSites: ['shop.test'] }));
    expect(raw.text).toContain('session=abc');
    expect(raw.text).toContain('hunter2');
    const typed = await tools.executeTool('get_request', { id: '7:a' }, ctx({ rawRequestSites: ['shop.test'], activeSecrets: new Set(['hunter2']) }));
    expect(typed.text).not.toContain('hunter2');
    const elsewhere = await tools.executeTool('get_request', { id: '7:a' }, ctx({ rawRequestSites: ['other.test'] }));
    expect(elsewhere.text).not.toContain('session=abc');
  });

  it('does not reach into another tab, and says so for an unknown id', async () => {
    const out = await tools.executeTool('get_request', { id: '9:c' }, ctx());
    expect(out.error).toBe(true);
    expect(out.text).toContain('No request with the id');
  });
});

describe('saved runs', () => {
  it('lists the saved runs, their requests and their console', async () => {
    const saved = await runs.saveRequests({
      title: '로그인 실패',
      status: 'fail',
      entries: [entry({ key: '3:z', tabId: 3 })],
      console: [{ id: 1, tabId: 3, at: 100, level: 'error', source: 'console', text: 'TypeError: x is undefined' }],
    });
    expect((await tools.executeTool('list_requests', { run: 'list' }, ctx())).text).toContain(`[${saved.id}] 로그인 실패 · fail · 1 requests, 1 console`);
    expect((await tools.executeTool('list_requests', { run: saved.id }, ctx())).text).toContain('[3:z] POST 401');
    const detail = await tools.executeTool('get_request', { id: '3:z', run: saved.id }, ctx());
    expect(detail.text).toContain('bad password');
    expect(detail.text).not.toContain('hunter2');
    expect((await tools.executeTool('get_console', { run: saved.id }, ctx())).text).toContain('TypeError: x is undefined');
    const missing = await tools.executeTool('list_requests', { run: 'nope' }, ctx());
    expect(missing.error).toBe(true);
  });
});
