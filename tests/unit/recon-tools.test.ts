import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NetEntry } from '../../src/lib/browser/network';
import type { ResendPlan } from '../../src/lib/resend/request';
import type { ResendResult, SendOptions } from '../../src/lib/resend/send';

const sent: ResendPlan[] = [];
let answer: (plan: ResendPlan) => ResendResult = () => ({ status: 200, statusText: 'OK', headers: [['content-type', 'application/json']], body: '{"id":2,"email":"bob@shop.test"}', bytes: 32, ms: 12 });

vi.mock('../../src/lib/resend/send', () => ({
  // The real queue takes the rate limit's turn right before sending: so does this one.
  sendResend: async (plan: ResendPlan, _signal: AbortSignal, opts?: SendOptions) => {
    await opts?.beforeSend?.();
    sent.push(plan);
    return answer(plan);
  },
}));

type Tools = typeof import('../../src/lib/agent/tools');
type Net = typeof import('../../src/lib/browser/network');
let tools: Tools;
let net: Net;

beforeAll(async () => {
  vi.stubGlobal('chrome', {
    debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
    tabs: { onCreated: { addListener: () => {} }, onRemoved: { addListener: () => {} }, onUpdated: { addListener: () => {} } },
    runtime: { id: 'ext' },
    storage: { local: { get: async () => ({}), set: async () => {} }, session: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: () => {} } },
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
  requestHeaders: { Cookie: 'session=COOKIESECRET', Accept: 'application/json' },
  status: 200,
  responseHeaders: { 'Content-Type': 'application/json' },
  responseBody: '{"id":1,"email":"alice@shop.test"}',
  ...over,
});

const browser = { tabId: 7, tab: async () => ({ url: 'https://shop.test/' }) } as never;
const ctx = (over: object = {}) => ({ browser, folders: [], vision: false, toolGroups: { recon: true }, memo: {}, ...over });

beforeEach(() => {
  sent.length = 0;
  answer = () => ({ status: 200, statusText: 'OK', headers: [['content-type', 'application/json']], body: '{"id":2,"email":"bob@shop.test"}', bytes: 32, ms: 12 });
  net.networkLog.entries.length = 0;
  net.networkLog.entries.push(
    entry({}),
    entry({ key: '7:p', requestId: 'p', method: 'POST', url: 'https://shop.test/api/orders', postData: '{"item":"a","qty":1}', requestHeaders: { Cookie: 'session=COOKIESECRET', 'Content-Type': 'application/json' } }),
    entry({ key: '7:d', requestId: 'd', resourceType: 'Document', url: 'https://shop.test/', responseHeaders: { 'Content-Type': 'text/html', 'Set-Cookie': 'sid=VAL; Path=/' }, responseBody: '<html></html>' }),
  );
});

describe('the recon group', () => {
  it('is off by default and adds the three tools when on', () => {
    const names = (g: object) => tools.getToolDefs({ folders: [], vision: false, toolGroups: g }).map((d) => d.name);
    for (const n of ['resend_request', 'endpoint_map', 'check_security_headers']) {
      expect(names({})).not.toContain(n);
      expect(names({ qa: true, dev: true })).not.toContain(n);
      expect(names({ recon: true })).toContain(n);
    }
  });

  it('marks only the passive tools read-only', async () => {
    const { READ_ONLY } = await import('../../src/lib/agent/tool-defs');
    expect(READ_ONLY.has('endpoint_map')).toBe(true);
    expect(READ_ONLY.has('check_security_headers')).toBe(true);
    expect(READ_ONLY.has('resend_request')).toBe(false);
  });

  it('refuses a call while the group is off', async () => {
    const out = await tools.executeTool('resend_request', { id: '7:a' }, ctx({ toolGroups: {} }));
    expect(out.error).toBe(true);
    expect(out.text).toMatch(/Recon/);
    expect(sent).toHaveLength(0);
  });
});

describe('resend_request', () => {
  it('sends a GET with a changed id without asking, records it, and compares the answers', async () => {
    const confirm = vi.fn(async () => true);
    const out = await tools.executeTool('resend_request', { id: '7:a', url: 'https://shop.test/api/users/2', note: 'other user' }, ctx({ confirm }));
    expect(out.error).toBeFalsy();
    expect(confirm).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe('https://shop.test/api/users/2');
    // The recorded cookie goes as recorded, through the header rule.
    expect(sent[0].ruleHeaders).toContainEqual({ name: 'Cookie', value: 'session=COOKIESECRET' });
    expect(out.text).toContain('200');
    expect(out.text).toContain('bob@shop.test');
    expect(out.text).toContain('JSON top-level keys: changed email, id');
    expect(out.text).not.toContain('COOKIESECRET');
    const rec = net.networkLog.entries.find((e) => e.resentFrom === '7:a')!;
    expect(rec).toMatchObject({ resendNote: 'other user', status: 200, tabId: 7 });
    expect(out.text).toContain(`[${rec.key}]`);
    const listed = await tools.executeTool('list_requests', {}, ctx({ toolGroups: { qa: true, recon: true } }));
    expect(listed.text).toContain(`resent from [7:a]`);
    expect(listed.text).toContain('other user');
    // A resent entry can itself be resent.
    const again = await tools.executeTool('resend_request', { id: rec.key }, ctx());
    expect(again.error).toBeFalsy();
  });

  it('asks before a POST; a decline is final and sends nothing', async () => {
    const confirm = vi.fn(async () => ({ ok: false, note: 'It waited for the user.' }));
    const out = await tools.executeTool('resend_request', { id: '7:p', set_json: { qty: 5 } }, ctx({ confirm }));
    expect(confirm).toHaveBeenCalledTimes(1);
    const [what, kind] = confirm.mock.calls[0] as unknown as [string, string];
    expect(kind).toBe('request');
    expect(what).toMatch(/^Resend POST shop\.test\/api\/orders/);
    expect(what).toContain('json qty = 5');
    expect(out.declined).toBe(true);
    expect(out.text).toMatch(/Do not retry/);
    expect(sent).toHaveLength(0);
  });

  it('refuses a POST when nobody can be asked, and asks through confirmResend when risky-click questions are off', async () => {
    const none = await tools.executeTool('resend_request', { id: '7:p' }, ctx());
    expect(none.error).toBe(true);
    expect(none.text).toMatch(/needs the user's approval/);
    expect(sent).toHaveLength(0);
    const confirmResend = vi.fn(async () => true);
    const asked = await tools.executeTool('resend_request', { id: '7:p' }, ctx({ confirmResend }));
    expect(confirmResend).toHaveBeenCalledTimes(1);
    expect(asked.error).toBeFalsy();
  });

  it('sends a POST the user allowed, with the changed body', async () => {
    const out = await tools.executeTool('resend_request', { id: '7:p', set_json: { qty: 5 } }, ctx({ confirm: async () => ({ ok: true, note: 'The user allowed it.' }) }));
    expect(out.error).toBeFalsy();
    expect(JSON.parse(sent[0].body!)).toEqual({ item: 'a', qty: 5 });
    expect(out.text).toContain('The user allowed it.');
  });

  it('asks about a GET whose address reads like deleting', async () => {
    const confirm = vi.fn(async () => true);
    await tools.executeTool('resend_request', { id: '7:a', url: 'https://shop.test/api/users/1/delete' }, ctx({ confirm }));
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('refuses another site, and what the site limit refuses, before anything is sent or asked', async () => {
    const confirm = vi.fn(async () => true);
    const off = await tools.executeTool('resend_request', { id: '7:p', url: 'https://evil.test/collect' }, ctx({ confirm }));
    expect(off.error).toBe(true);
    expect(off.text).toMatch(/not on the same site/);
    const { makeSitePolicy } = await import('../../src/lib/agent/sites');
    const limited = await tools.executeTool('resend_request', { id: '7:a', url: 'https://admin.shop.test/x' }, ctx({ confirm, sites: makeSitePolicy('shop.test', '') }));
    expect(limited.error).toBe(true);
    expect(sent).toHaveLength(0);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('never shows a hidden value, even when the server echoes it back', async () => {
    answer = () => ({ status: 200, statusText: 'OK', headers: [['content-type', 'text/plain']], body: 'you sent session=COOKIESECRET', bytes: 30, ms: 3 });
    const out = await tools.executeTool('resend_request', { id: '7:a' }, ctx());
    expect(out.text).not.toContain('COOKIESECRET');
  });

  it('hides URL-encoded and base64 echoes of a hidden value too', async () => {
    answer = () => ({ status: 200, statusText: 'OK', headers: [['content-type', 'text/plain']], body: `a=${encodeURIComponent('session=COOKIESECRET')} b=${btoa('COOKIESECRET')}`, bytes: 30, ms: 3 });
    const out = await tools.executeTool('resend_request', { id: '7:a' }, ctx());
    expect(out.text).not.toContain(btoa('COOKIESECRET'));
    expect(out.text).not.toContain('COOKIESECRET');
  });

  it('get_request hides a hidden value the recorded resend\'s answer echoed back', async () => {
    answer = () => ({ status: 200, statusText: 'OK', headers: [['content-type', 'text/plain']], body: 'you sent session=COOKIESECRET', bytes: 30, ms: 3 });
    await tools.executeTool('resend_request', { id: '7:a' }, ctx());
    const rec = net.networkLog.entries.find((e) => e.resentFrom === '7:a')!;
    const out = await tools.executeTool('get_request', { id: rec.key }, ctx({ toolGroups: { recon: true, qa: true } }));
    expect(out.text).toContain('you sent');
    expect(out.text).not.toContain('COOKIESECRET');
  });

  it('asks about a GET that overrides its method by header or query, and an OPTIONS with a body', async () => {
    const confirm = vi.fn(async () => true);
    await tools.executeTool('resend_request', { id: '7:a', set_headers: { 'X-HTTP-Method-Override': 'DELETE' } }, ctx({ confirm }));
    await tools.executeTool('resend_request', { id: '7:a', set_query: { _method: 'delete' } }, ctx({ confirm }));
    await tools.executeTool('resend_request', { id: '7:a', method: 'OPTIONS', body: 'x' }, ctx({ confirm }));
    expect(confirm).toHaveBeenCalledTimes(3);
  });

  it('shows the masked address and body in the question', async () => {
    const confirm = vi.fn(async () => true);
    await tools.executeTool('resend_request', { id: '7:p', set_query: { token: 'QTOKENSECRET', page: '2' }, set_json: { password: 'PWSECRET' } }, ctx({ confirm }));
    const [what] = confirm.mock.calls[0] as unknown as [string];
    expect(what).toContain('page=2');
    expect(what).toContain('body:');
    expect(what).not.toContain('QTOKENSECRET');
    expect(what).not.toContain('PWSECRET');
  });

  it('refuses moving an https request to plain http', async () => {
    const out = await tools.executeTool('resend_request', { id: '7:a', url: 'http://shop.test/api/users/2' }, ctx());
    expect(out.error).toBe(true);
    expect(sent).toHaveLength(0);
  });

  it('shows where a redirect points without following it', async () => {
    answer = () => ({ status: 302, statusText: 'Found', redirectTo: 'https://shop.test/login', headers: [['location', '/login']], body: '', bytes: 0, ms: 2 });
    const out = await tools.executeTool('resend_request', { id: '7:a' }, ctx());
    expect(out.text).toMatch(/redirect.*https:\/\/shop\.test\/login/i);
    expect(sent).toHaveLength(1);
  });

  it('refuses past the cap of the conversation', async () => {
    const memo = {};
    const limited = ctx({ memo, resendLimits: { perSecond: 10, cap: 1 } });
    expect((await tools.executeTool('resend_request', { id: '7:a' }, limited)).error).toBeFalsy();
    const second = await tools.executeTool('resend_request', { id: '7:a' }, limited);
    expect(second.error).toBe(true);
    expect(second.text).toMatch(/limit of 1 resend/);
    expect(sent).toHaveLength(1);
  });

  it('explains an unknown id and bad arguments', async () => {
    expect((await tools.executeTool('resend_request', { id: 'nope' }, ctx())).text).toMatch(/list_requests/);
    expect((await tools.executeTool('resend_request', { id: '7:a', set_headers: 'x' }, ctx())).text).toMatch(/set_headers/);
  });
});

describe('endpoint_map and check_security_headers', () => {
  it('endpoint_map lists the tab\'s endpoints without values', async () => {
    const out = await tools.executeTool('endpoint_map', {}, ctx());
    expect(out.text).toContain('GET shop.test/api/users/{id}');
    expect(out.text).toContain('POST shop.test/api/orders');
    expect(out.text).toContain('body: item, qty');
    expect(out.text).not.toContain('COOKIESECRET');
  });

  it('check_security_headers reads the main document and the site\'s API responses and sends nothing', async () => {
    const out = await tools.executeTool('check_security_headers', {}, ctx());
    expect(out.text).toMatch(/No request was sent/);
    expect(out.text).toContain('[7:d');
    expect(out.text).toMatch(/Cookie "sid"/);
    expect(out.text).not.toContain('VAL;');
    expect(sent).toHaveLength(0);
    const one = await tools.executeTool('check_security_headers', { id: '7:a', include_api: false }, ctx());
    expect(one.text).toMatch(/1 recorded response/);
  });
});
