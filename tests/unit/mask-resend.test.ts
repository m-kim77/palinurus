import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NetEntry } from '../../src/lib/browser/network';
import type { ResendPlan } from '../../src/lib/resend/request';
import type { ResendResult, SendOptions } from '../../src/lib/resend/send';

const CANARY = 'cnryW5eR3tY1uI9o';
let answer: (plan: ResendPlan) => ResendResult;

vi.mock('../../src/lib/resend/send', () => ({
  // The real queue takes the rate limit's turn right before sending: so does this one.
  sendResend: async (plan: ResendPlan, _signal: AbortSignal, opts?: SendOptions) => {
    await opts?.beforeSend?.();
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
  requestHeaders: { Accept: 'application/json' },
  status: 200,
  responseHeaders: { 'Content-Type': 'application/json' },
  responseBody: '{"id":1}',
  ...over,
});

const browser = { tabId: 7, tab: async () => ({ url: 'https://shop.test/' }) } as never;
const ctx = (over: object = {}) => ({ browser, folders: [], vision: false, toolGroups: { recon: true }, memo: {}, ...over });

beforeEach(() => {
  answer = () => ({ status: 200, statusText: 'OK', headers: [['content-type', 'text/plain']], body: 'ok', bytes: 2, ms: 1 });
  net.networkLog.entries.length = 0;
  net.networkLog.entries.push(entry({}));
});

describe('resend_request masks before it cuts or echoes', () => {
  it('a typed secret across the body cut is hidden, on a raw site too', async () => {
    answer = () => ({ status: 200, statusText: 'OK', headers: [['content-type', 'text/plain']], body: `${'x'.repeat(195)}${CANARY}`, bytes: 300, ms: 1 });
    const out = await tools.executeTool('resend_request', { id: '7:a', max_body_chars: 200 }, ctx({ rawRequestSites: ['shop.test'], activeSecrets: new Set([CANARY]) }));
    expect(out.text).not.toContain(CANARY.slice(0, 5));
  });

  it('the changes it echoes are masked like any other text', async () => {
    const out = await tools.executeTool('resend_request', { id: '7:a', set_query: { auth: CANARY }, url: `https://shop.test/api/users/1?sig=${CANARY}` }, ctx());
    expect(out.text).not.toContain(CANARY);
  });

  it('is not raw when the recorded request was itself resent from a site that is not raw', async () => {
    net.networkLog.entries.push(entry({ key: '7:r', requestId: 'r', url: 'https://www.shop.test/x', resentFrom: '7:o', resentFromUrl: 'https://other.test/x' }));
    answer = () => ({ status: 200, statusText: 'OK', headers: [['content-type', 'application/json']], body: `{"token":"${CANARY}"}`, bytes: 30, ms: 1 });
    const out = await tools.executeTool('resend_request', { id: '7:r' }, ctx({ rawRequestSites: ['www.shop.test'] }));
    expect(out.text).not.toContain(CANARY);
  });

  it('hides a credential in a non-JSON response body', async () => {
    answer = () => ({ status: 200, statusText: 'OK', headers: [['content-type', 'text/html']], body: `<script>var apiKey = "${CANARY}";</script>`, bytes: 60, ms: 1 });
    const out = await tools.executeTool('resend_request', { id: '7:a' }, ctx());
    expect(out.text).not.toContain(CANARY);
  });
});
