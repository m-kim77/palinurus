import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NetEntry } from '../../src/lib/browser/network';
import type { Identity } from '../../src/lib/recon/identity';
import type { ResendPlan } from '../../src/lib/resend/request';
import type { ResendResult, SendOptions } from '../../src/lib/resend/send';

const sent: ResendPlan[] = [];
const json = (body: string, status = 200): ResendResult => ({ status, statusText: 'OK', headers: [['content-type', 'application/json']], body, bytes: body.length, ms: 5 });
let answer: (plan: ResendPlan) => ResendResult = () => json('{"id":2,"email":"bob@shop.test"}');

vi.mock('../../src/lib/resend/send', () => ({
  // The real queue takes the rate limit's turn right before sending: so does this one.
  sendResend: async (plan: ResendPlan, _signal: AbortSignal, opts?: SendOptions) => {
    await opts?.beforeSend?.();
    sent.push(plan);
    return answer(plan);
  },
}));

const B: Identity = {
  name: 'B',
  site: 'shop.test',
  capturedAt: 1,
  cookies: [{ name: 'session', value: 'BOBSECRET', domain: 'shop.test', path: '/', secure: true }],
  authorization: 'Bearer BOBTOKEN',
  authorizationOrigin: 'https://shop.test',
};
const session: Record<string, unknown> = {};

type Tools = typeof import('../../src/lib/agent/tools');
type Net = typeof import('../../src/lib/browser/network');
let tools: Tools;
let net: Net;

beforeAll(async () => {
  vi.stubGlobal('chrome', {
    debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
    tabs: { onCreated: { addListener: () => {} }, onRemoved: { addListener: () => {} }, onUpdated: { addListener: () => {} } },
    runtime: { id: 'ext' },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      session: { get: async (k: string) => ({ [k]: session[k] }), set: async (o: Record<string, unknown>) => Object.assign(session, o) },
      onChanged: { addListener: () => {} },
    },
  });
  tools = await import('../../src/lib/agent/tools');
  net = await import('../../src/lib/browser/network');
});

const entry = (over: Partial<NetEntry>): NetEntry => ({
  key: '7:a',
  requestId: 'a',
  tabId: 7,
  method: 'GET',
  url: 'https://shop.test/api/users/1',
  resourceType: 'Fetch',
  startedAt: 100,
  endedAt: 120,
  requestHeaders: { Cookie: 'session=ALICESECRET', Authorization: 'Bearer ALICETOKEN', Accept: 'application/json' },
  status: 200,
  responseHeaders: { 'Content-Type': 'application/json' },
  responseBody: '{"id":1,"email":"alice@shop.test"}',
  ...over,
});

const browser = { tabId: 7, tab: async () => ({ url: 'https://shop.test/' }) } as never;
const ctx = (over: object = {}) => ({ browser, folders: [], vision: false, toolGroups: { recon: true, qa: true }, memo: {}, ...over });

beforeEach(async () => {
  sent.length = 0;
  answer = () => json('{"id":2,"email":"bob@shop.test"}');
  const { IDENTITY_STORAGE_KEY } = await import('../../src/lib/recon/identity-store');
  session[IDENTITY_STORAGE_KEY] = [B];
  net.networkLog.clear();
  net.networkLog.entries.push(
    entry({}),
    entry({ key: '7:m', requestId: 'm', url: 'https://shop.test/api/me', responseBody: '{"id":1,"role":"admin"}' }),
    entry({ key: '7:p', requestId: 'p', method: 'POST', url: 'https://shop.test/api/orders', postData: '{"qty":1}' }),
    entry({ key: '7:o', requestId: 'o', url: 'https://other.test/api/x' }),
  );
});

describe('the new recon tools', () => {
  it('are offered only with the recon group, and the ones that send nothing are read-only', async () => {
    const { READ_ONLY } = await import('../../src/lib/agent/tool-defs');
    const names = (g: object) => tools.getToolDefs({ folders: [], vision: false, toolGroups: g }).map((d) => d.name);
    const reading = ['get_storage', 'search_sources', 'get_source', 'list_sockets', 'get_frames'];
    for (const n of [...reading, 'compare_access']) {
      expect(names({})).not.toContain(n);
      expect(names({ recon: true })).toContain(n);
    }
    for (const n of reading) expect(READ_ONLY.has(n)).toBe(true);
    expect(READ_ONLY.has('compare_access')).toBe(false);
  });

  it('are refused while the group is off', async () => {
    for (const n of ['get_storage', 'list_sockets', 'compare_access']) {
      const out = await tools.executeTool(n, {}, ctx({ toolGroups: {} }));
      expect(out.text).toMatch(/Recon/);
    }
  });
});

describe('resend_request as another identity', () => {
  it("sends the identity's cookie and authorization instead of the recorded ones, and never shows them", async () => {
    answer = () => json('{"echo":"session=BOBSECRET Bearer BOBTOKEN BOBTOKEN"}');
    const out = await tools.executeTool('resend_request', { id: '7:a', as: 'b' }, ctx({ rawRequestSites: ['shop.test'] }));
    expect(out.error).toBeFalsy();
    expect(sent[0].ruleHeaders).toContainEqual({ name: 'Cookie', value: 'session=BOBSECRET' });
    expect(sent[0].fetchHeaders).toContainEqual(['Authorization', 'Bearer BOBTOKEN']);
    expect(JSON.stringify(sent[0])).not.toContain('ALICE');
    expect(out.text).toMatch(/as identity "B"/);
    expect(out.text).not.toContain('BOBSECRET');
    expect(out.text).not.toContain('BOBTOKEN');
    const rec = net.networkLog.entries.find((e) => e.resentFrom === '7:a')!;
    const detail = await tools.executeTool('get_request', { id: rec.key }, ctx({ rawRequestSites: ['shop.test'] }));
    expect(detail.text).not.toContain('BOBSECRET');
    expect(detail.text).not.toContain('BOBTOKEN');
  });

  it('sends no login at all as anonymous', async () => {
    await tools.executeTool('resend_request', { id: '7:a', as: 'anonymous' }, ctx());
    const all = JSON.stringify(sent[0]);
    expect(all).not.toMatch(/Cookie|Authorization/i);
  });

  it('refuses an unknown identity, saying how the user adds one, and sends nothing', async () => {
    const out = await tools.executeTool('resend_request', { id: '7:a', as: 'C' }, ctx());
    expect(out.error).toBe(true);
    expect(out.text).toMatch(/No identity "C".*"B"/s);
    expect(out.text).toMatch(/Save this tab's login as identity B/);
    expect(sent).toHaveLength(0);
  });

  it('refuses using an identity on another site', async () => {
    const out = await tools.executeTool('resend_request', { id: '7:o', as: 'B' }, ctx());
    expect(out.error).toBe(true);
    expect(out.text).toMatch(/captured on shop\.test/);
    expect(sent).toHaveLength(0);
  });

  it('names the identity in the approval question', async () => {
    const confirm = vi.fn(async () => true);
    await tools.executeTool('resend_request', { id: '7:p', as: 'B' }, ctx({ confirm }));
    expect((confirm.mock.calls[0] as unknown as [string])[0]).toMatch(/as identity "B"/);
    expect((confirm.mock.calls[0] as unknown as [string])[0]).not.toContain('BOBSECRET');
  });
});

describe('compare_access', () => {
  it('resends each GET as the identity and gives a verdict per request, skipping what is not GET or HEAD', async () => {
    answer = (plan) => (plan.url.endsWith('/me') ? json('{"id":1,"role":"admin"}') : json('{"id":2,"email":"bob@shop.test"}'));
    const out = await tools.executeTool('compare_access', { ids: ['7:a', '7:m', '7:p'], as: 'B' }, ctx());
    expect(out.error).toBeFalsy();
    expect(sent).toHaveLength(2);
    expect(out.text).toMatch(/\[7:a\] GET https:\/\/shop\.test\/api\/users\/1 \| 200, \d+ B \| 200, \d+ B \| different/);
    expect(out.text).toMatch(/JSON keys: .*email/);
    expect(out.text).toMatch(/\[7:m\].*same data came back/);
    expect(out.text).toMatch(/\[7:p\].*skipped/);
    expect(out.text).not.toContain('BOBSECRET');
  });

  it('calls a 401 for anonymous denied', async () => {
    answer = () => json('{"error":"login"}', 401);
    const out = await tools.executeTool('compare_access', { ids: ['7:a'], as: 'anonymous' }, ctx());
    expect(out.text).toMatch(/\[7:a\].*denied/);
  });

  it('refuses no ids, too many ids, and a site without that identity', async () => {
    expect((await tools.executeTool('compare_access', { ids: [], as: 'B' }, ctx())).text).toMatch(/1 to 20/);
    expect((await tools.executeTool('compare_access', { ids: Array.from({ length: 21 }, (_, i) => String(i)), as: 'B' }, ctx())).text).toMatch(/1 to 20/);
    const none = await tools.executeTool('compare_access', { ids: ['7:a'], as: 'Z' }, ctx());
    expect(none.error).toBe(true);
    expect(none.text).toMatch(/Save this tab's login as identity B/);
    expect(sent).toHaveLength(0);
  });
});

describe('list_sockets and get_frames', () => {
  it('list the tab\'s connections and page through a connection\'s frames, masked', async () => {
    net.networkLog.frames.open(7, 'w1', 'wss://shop.test/live', 'websocket');
    net.networkLog.frames.frame('w1', 'sent', 1, '{"token":"tok-secret","op":"sub"}');
    const list = await tools.executeTool('list_sockets', {}, ctx());
    expect(list.text).toMatch(/\[ws\d+\] WebSocket wss:\/\/shop\.test\/live/);
    const id = /\[(ws\d+)\]/.exec(list.text)![1];
    const frames = await tools.executeTool('get_frames', { id }, ctx());
    expect(frames.text).toContain('"op":"sub"');
    expect(frames.text).not.toContain('tok-secret');
    const unknown = await tools.executeTool('get_frames', { id: 'ws999' }, ctx());
    expect(unknown.error).toBe(true);
    expect(unknown.text).toMatch(/list_sockets/);
  });
});

describe('list_sockets and get_frames under a site limit', () => {
  it('leave out and refuse a connection whose own address is outside the allowed sites', async () => {
    const { makeSitePolicy } = await import('../../src/lib/agent/sites');
    net.networkLog.frames.open(7, 'w1', 'wss://shop.test/live', 'websocket');
    const id = /\[(ws\d+)\]/.exec((await tools.executeTool('list_sockets', {}, ctx())).text)![1];
    const sites = makeSitePolicy('other.test', undefined);
    const list = await tools.executeTool('list_sockets', {}, ctx({ sites }));
    expect(list.text).not.toContain('shop.test/live');
    expect(list.text).toMatch(/left out/);
    const frames = await tools.executeTool('get_frames', { id }, ctx({ sites }));
    expect(frames.error).toBe(true);
    expect(frames.text).toMatch(/not one of the allowed sites/);
  });
});

describe('the identity store', () => {
  it('keeps up to 5 identities in session storage, refuses bad names, and deletes', async () => {
    const store = await import('../../src/lib/recon/identity-store');
    session[store.IDENTITY_STORAGE_KEY] = [];
    for (const n of ['A', 'B', 'C', 'D', 'E']) expect(await store.saveIdentity({ ...B, name: n })).toBeUndefined();
    expect(await store.saveIdentity({ ...B, name: 'F' })).toMatch(/at most 5/i);
    expect(await store.saveIdentity({ ...B, name: 'anonymous' })).toMatch(/reserved/);
    await store.deleteIdentity('C');
    expect((await store.listIdentities()).map((i) => i.name)).toEqual(['A', 'B', 'D', 'E']);
    expect(Object.keys(session)).toContain(store.IDENTITY_STORAGE_KEY);
  });

  it('ignores malformed stored data', async () => {
    const store = await import('../../src/lib/recon/identity-store');
    session[store.IDENTITY_STORAGE_KEY] = [{ name: 1 }, 'junk', { ...B, cookies: 'x' }];
    expect(await store.listIdentities()).toEqual([]);
  });
});
