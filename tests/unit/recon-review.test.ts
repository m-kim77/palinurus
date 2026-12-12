import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NetEntry } from '../../src/lib/browser/network';
import type { Identity } from '../../src/lib/recon/identity';
import type { ResendPlan } from '../../src/lib/resend/request';
import type { ResendResult, SendOptions } from '../../src/lib/resend/send';

// Reproducers for the external review of the recon tools (D1, D3–D6): each one failed before its fix.

const sent: ResendPlan[] = [];
const json = (body: string, status = 200, bytes = body.length): ResendResult => ({ status, statusText: 'OK', headers: [['content-type', 'application/json']], body, bytes, ms: 5 });
let answer: (plan: ResendPlan) => ResendResult = () => json('{"id":2}');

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
let storeKey = '';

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
  storeKey = (await import('../../src/lib/recon/identity-store')).IDENTITY_STORAGE_KEY;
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
  responseBody: '{"id":1}',
  ...over,
});

const browser = { tabId: 7, tab: async () => ({ url: 'https://shop.test/' }) } as never;
const ctx = (over: object = {}) => ({ browser, folders: [], vision: false, toolGroups: { recon: true, qa: true }, memo: {}, ...over });
const sentText = (p: ResendPlan) => JSON.stringify(p);

beforeEach(() => {
  sent.length = 0;
  answer = () => json('{"id":2}');
  session[storeKey] = [B];
  net.networkLog.clear();
  net.networkLog.entries.push(entry({}));
});

async function resentAsB(): Promise<NetEntry> {
  const out = await tools.executeTool('resend_request', { id: '7:a', as: 'B' }, ctx());
  expect(out.error).toBeFalsy();
  return net.networkLog.entries.find((e) => e.resentFrom === '7:a')!;
}

describe('D1: a resend record keeps a reference to the identity, never its values', () => {
  it('does not keep the identity values in the record', async () => {
    const rec = await resentAsB();
    expect(JSON.stringify(rec)).not.toMatch(/BOBSECRET|BOBTOKEN/);
    expect(rec.identityRef).toEqual({ name: 'B', site: 'shop.test', capturedAt: 1 });
  });

  it('refuses to resend the record of a deleted identity without as, and sends nothing', async () => {
    const rec = await resentAsB();
    session[storeKey] = [];
    const out = await tools.executeTool('resend_request', { id: rec.key }, ctx());
    expect(out.error).toBe(true);
    expect(out.text).toMatch(/identity "B".*no longer exists/s);
    expect(out.text).toMatch(/as/);
    expect(sent).toHaveLength(1);
  });

  it('refuses when the identity was captured again under the same name', async () => {
    const rec = await resentAsB();
    session[storeKey] = [{ ...B, capturedAt: 2, cookies: [{ ...B.cookies[0], value: 'NEWBOB' }] }];
    const out = await tools.executeTool('resend_request', { id: rec.key }, ctx());
    expect(out.error).toBe(true);
    expect(out.text).toMatch(/captured again/);
    expect(sent).toHaveLength(1);
  });

  it('wears the identity afresh when it is unchanged, or when as names it again', async () => {
    const rec = await resentAsB();
    await tools.executeTool('resend_request', { id: rec.key }, ctx());
    expect(sentText(sent[1])).toContain('BOBSECRET');
    session[storeKey] = [{ ...B, capturedAt: 2, cookies: [{ ...B.cookies[0], value: 'NEWBOB' }] }];
    const out = await tools.executeTool('resend_request', { id: rec.key, as: 'B' }, ctx());
    expect(out.error).toBeFalsy();
    expect(sentText(sent[2])).toContain('NEWBOB');
    expect(sentText(sent[2])).not.toContain('BOBSECRET');
  });

  it('keeps an anonymous resend anonymous when resent again', async () => {
    await tools.executeTool('resend_request', { id: '7:a', as: 'anonymous' }, ctx());
    const rec = net.networkLog.entries.find((e) => e.resentFrom === '7:a')!;
    await tools.executeTool('resend_request', { id: rec.key }, ctx());
    expect(sentText(sent[1])).not.toMatch(/Cookie|Authorization|ALICE/i);
  });
});

describe('D3: anonymous and as remove every credential header and report credentials left in the URL and body', () => {
  beforeEach(() => {
    net.networkLog.entries.push(
      entry({
        key: '7:q',
        requestId: 'q',
        method: 'POST',
        url: 'https://shop.test/api/orders?access_token=ALICEQ&page=1',
        requestHeaders: { Cookie: 'session=ALICESECRET', 'X-Api-Key': 'ALICEKEY', Accept: 'application/json' },
        postData: '{"csrf_token":"ALICEBODY","qty":1}',
      }),
    );
  });

  for (const as of ['anonymous', 'B']) {
    it(`as ${as}: keeps the URL and body as recorded and names what still carries the recorded account's values`, async () => {
      const out = await tools.executeTool('resend_request', { id: '7:q', as }, ctx({ confirm: async () => true }));
      expect(out.error).toBeFalsy();
      expect(sentText(sent[0])).not.toMatch(/ALICESECRET|ALICEKEY/);
      expect(sent[0].url).toBe('https://shop.test/api/orders?access_token=ALICEQ&page=1');
      expect(sent[0].body).toBe('{"csrf_token":"ALICEBODY","qty":1}');
      expect(out.text).toMatch(/still carries the recorded account's access_token \(URL query\)/);
      expect(out.text).toMatch(/still carries the recorded account's csrf_token \(body\)/);
      expect(out.text).not.toMatch(/ALICEQ|ALICEBODY/);
    });
  }

  it('says the same in the tool description', async () => {
    const def = tools.getToolDefs({ folders: [], vision: false, toolGroups: { recon: true } }).find((d) => d.name === 'resend_request')!;
    const asDesc = ((def.parameters as { properties: unknown }).properties as Record<string, { description: string }>).as.description;
    expect(asDesc).toMatch(/every credential header/);
    expect(asDesc).toMatch(/still carries/);
    expect(asDesc).not.toMatch(/Only the recorded cookie and authorization/);
  });
});

describe('D4: a decline in compare_access ends the run with the declined result', () => {
  it('stops at the first decline and tells the model not to retry', async () => {
    net.networkLog.entries.push(entry({ key: '7:d', requestId: 'd', url: 'https://shop.test/api/users/1/delete' }), entry({ key: '7:e', requestId: 'e', url: 'https://shop.test/api/users/2/delete' }));
    const confirm = vi.fn(async () => false);
    const out = await tools.executeTool('compare_access', { ids: ['7:d', '7:e'], as: 'B' }, ctx({ confirm }));
    expect(out.declined).toBe(true);
    expect(out.error).toBe(true);
    expect(out.text).toMatch(/declined/);
    expect(out.text).toMatch(/Do not retry/);
    expect(out.text).not.toMatch(/\| error/);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(0);
  });
});

describe('D5: compare_access compares whole bodies and reports bytes', () => {
  it('calls bodies that differ after max_body_chars different', async () => {
    const same = 'A'.repeat(300);
    net.networkLog.entries.push(entry({ key: '7:l', requestId: 'l', responseBody: `{"x":"${same}1"}` }));
    answer = () => json(`{"x":"${same}2"}`);
    const out = await tools.executeTool('compare_access', { ids: ['7:l'], as: 'B', max_body_chars: 200 }, ctx());
    expect(out.text).toMatch(/\[7:l\].*\| different/);
  });

  it('gives both lengths in bytes', async () => {
    net.networkLog.entries.push(entry({ key: '7:u', requestId: 'u', responseBody: '{"n":"éé"}' }));
    answer = () => json('{"n":"éé"}', 200, 12);
    const out = await tools.executeTool('compare_access', { ids: ['7:u'], as: 'B' }, ctx());
    expect(out.text).toMatch(/\[7:u\].*\| 200, 12 B \| 200, 12 B \| same data came back/);
  });

  it('says when the recorded body was itself truncated', async () => {
    net.networkLog.entries.push(entry({ key: '7:t', requestId: 't', responseBody: '{"id":1', bodyTruncated: true }));
    answer = () => json('{"id":1,"more":true}');
    const out = await tools.executeTool('compare_access', { ids: ['7:t'], as: 'B' }, ctx());
    expect(out.text).toMatch(/\[7:t\].*original body was recorded truncated/);
  });
});

describe('D6: list_sockets and get_frames judge each connection by its own URL', () => {
  it('leave out a connection to a site outside the limit, even from an allowed tab', async () => {
    const { makeSitePolicy } = await import('../../src/lib/agent/sites');
    net.networkLog.frames.open(7, 'w-ok', 'wss://shop.test/live', 'websocket');
    net.networkLog.frames.open(7, 'w-out', 'wss://tracker.test/feed', 'websocket');
    net.networkLog.frames.frame('w-out', 'received', 1, '{"msg":"from tracker"}');
    const sites = makeSitePolicy('shop.test', undefined);
    const list = await tools.executeTool('list_sockets', {}, ctx({ sites }));
    expect(list.error).toBeFalsy();
    expect(list.text).toMatch(/wss:\/\/shop\.test\/live/);
    expect(list.text).not.toMatch(/tracker\.test/);
    expect(list.text).toMatch(/1 connection .*left out/);
    const all = await tools.executeTool('list_sockets', {}, ctx());
    const outId = /\[(ws\d+)\] WebSocket wss:\/\/tracker/.exec(all.text)![1];
    const frames = await tools.executeTool('get_frames', { id: outId }, ctx({ sites }));
    expect(frames.error).toBe(true);
    expect(frames.text).toMatch(/not one of the allowed sites/);
    expect(frames.text).not.toMatch(/from tracker/);
  });

  it('read a connection to an allowed site from a tab whose own page is outside the limit', async () => {
    const { makeSitePolicy } = await import('../../src/lib/agent/sites');
    net.networkLog.frames.open(7, 'w-ok', 'wss://shop.test/live', 'websocket');
    const other = { tabId: 7, tab: async () => ({ url: 'https://elsewhere.test/' }) } as never;
    const list = await tools.executeTool('list_sockets', {}, ctx({ browser: other, sites: makeSitePolicy('shop.test', undefined) }));
    expect(list.error).toBeFalsy();
    expect(list.text).toMatch(/wss:\/\/shop\.test\/live/);
  });
});

describe('security review follow-ups', () => {
  it('compare_access names the credentials as left in the URL, so a same-data verdict is not taken at face value', async () => {
    net.networkLog.entries.push(entry({ key: '7:k', requestId: 'k', url: 'https://shop.test/api/orders?access_token=ALICEQ', responseBody: '{"id":2}' }));
    const out = await tools.executeTool('compare_access', { ids: ['7:k'], as: 'B' }, ctx());
    expect(out.text).toMatch(/\[7:k\].*still carries the recorded account's access_token \(URL query\)/);
    expect(out.text).not.toContain('ALICEQ');
  });

  it('says only credential-named query parameters and top-level body fields were checked', async () => {
    net.networkLog.entries.push(entry({ key: '7:k', requestId: 'k', url: 'https://shop.test/api/orders?access_token=ALICEQ' }));
    const out = await tools.executeTool('resend_request', { id: '7:k', as: 'anonymous' }, ctx());
    expect(out.text).toMatch(/only credential-named query parameters and top-level body fields are checked/);
  });

  it('reports an Authorization it withheld', async () => {
    session[storeKey] = [{ ...B, authorizationOrigin: undefined }];
    const out = await tools.executeTool('resend_request', { id: '7:a', as: 'B' }, ctx());
    expect(out.text).toMatch(/Authorization of identity "B" was not sent/);
    expect(sentText(sent[0])).not.toContain('BOBTOKEN');
  });

  it('blanks URL-encoded, JSON-escaped and base64 echoes of the identity values in the record', async () => {
    session[storeKey] = [{ ...B, cookies: [{ ...B.cookies[0], value: 'BOB/SEC"RET=' }] }];
    const v = 'BOB/SEC"RET=';
    answer = () => json(JSON.stringify({ a: encodeURIComponent(v), b: v, c: btoa(v) }));
    await tools.executeTool('resend_request', { id: '7:a', as: 'B' }, ctx());
    const rec = net.networkLog.entries.find((e) => e.resentFrom === '7:a')!;
    expect(rec.responseBody).not.toContain(encodeURIComponent(v));
    expect(rec.responseBody).not.toContain('BOB/SEC\\"RET=');
    expect(rec.responseBody).not.toContain(btoa(v));
  });

  it('refuses to send when the identity was captured again while the user was being asked', async () => {
    net.networkLog.entries.push(entry({ key: '7:p', requestId: 'p', method: 'POST', url: 'https://shop.test/api/orders', postData: '{"qty":1}' }));
    const confirm = vi.fn(async () => {
      session[storeKey] = [{ ...B, capturedAt: 9 }];
      return true;
    });
    const out = await tools.executeTool('resend_request', { id: '7:p', as: 'B' }, ctx({ confirm }));
    expect(out.error).toBe(true);
    expect(out.text).toMatch(/captured again/);
    expect(sent).toHaveLength(0);
  });

  it('refuses a multi-tenant parent host in the unmasked-sites list', async () => {
    const { isPublicSuffixEntry } = await import('../../src/lib/browser/public-suffix');
    for (const e of ['amazonaws.com', 'cloudapp.net', 's3.amazonaws.com', 'r2.dev']) expect(isPublicSuffixEntry(e)).toBe(true);
    expect(isPublicSuffixEntry('mybucket.s3.amazonaws.com')).toBe(false);
  });
});
