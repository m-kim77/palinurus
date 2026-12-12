import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NetEntry } from '../../src/lib/browser/network';

// resend_request through the real send queue (src/lib/resend/send.ts): only fetch and chrome.* are fakes.

type Tools = typeof import('../../src/lib/agent/tools');
type Net = typeof import('../../src/lib/browser/network');
let tools: Tools;
let net: Net;

beforeAll(async () => {
  vi.stubGlobal('chrome', {
    debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
    tabs: { onCreated: { addListener: () => {} }, onRemoved: { addListener: () => {} }, onUpdated: { addListener: () => {} } },
    runtime: { id: 'ext' },
    declarativeNetRequest: { updateSessionRules: async () => {} },
    webRequest: { onHeadersReceived: { addListener: () => {}, removeListener: () => {} } },
    storage: { local: { get: async () => ({}), set: async () => {} }, session: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: () => {} } },
  });
  tools = await import('../../src/lib/agent/tools');
  net = await import('../../src/lib/browser/network');
});

const recorded: NetEntry = {
  key: '9:a',
  requestId: 'a',
  tabId: 9,
  method: 'GET',
  url: 'https://pace.test/api/items/1',
  resourceType: 'Fetch',
  startedAt: 100,
  endedAt: 120,
  requestHeaders: { Accept: 'application/json' },
  status: 200,
  responseHeaders: { 'Content-Type': 'application/json' },
  responseBody: '{"id":1}',
};

const browser = { tabId: 9, tab: async () => ({ url: 'https://pace.test/' }) } as never;
const ctx = (over: object = {}) => ({ browser, folders: [], vision: false, toolGroups: { recon: true }, memo: {}, ...over });
const ok = () => new Response('{"id":2}', { status: 200, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  net.networkLog.entries.length = 0;
  net.networkLog.entries.push(recorded);
});

const realFetch = globalThis.fetch;
afterEach(() => {
  vi.useRealTimers();
  globalThis.fetch = realFetch;
});

describe('resend_request pacing', () => {
  it('spaces the sends themselves by the rate, also when they waited behind a slow one in the send queue', async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const starts: number[] = [];
    let releaseFirst = () => {};
    globalThis.fetch = vi.fn(async () => {
      starts.push(Date.now());
      if (starts.length === 1) await new Promise<void>((r) => (releaseFirst = r));
      return ok();
    });
    const limits = { resendLimits: { perSecond: 1, cap: 10 } };
    const calls = [ctx(limits), ctx(limits), ctx(limits)].map((c) => tools.executeTool('resend_request', { id: '9:a' }, c));
    await vi.advanceTimersByTimeAsync(5_000);
    releaseFirst();
    await vi.advanceTimersByTimeAsync(5_000);
    const outs = await Promise.all(calls);
    expect(outs.map((o) => o.error ?? false)).toEqual([false, false, false]);
    expect(starts).toHaveLength(3);
    const gaps = starts.slice(1).map((at, i) => at - starts[i]);
    for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(1000);
  });

  it("reports a Stop during the wait for its turn as the user's stop, and sends nothing", async () => {
    vi.useFakeTimers({ now: 2_000_000 });
    globalThis.fetch = vi.fn(async () => ok());
    const limits = { resendLimits: { perSecond: 1, cap: 10 } };
    expect((await tools.executeTool('resend_request', { id: '9:a' }, ctx(limits))).error).toBeFalsy();
    const stop = new AbortController();
    const pending = tools.executeTool('resend_request', { id: '9:a' }, ctx({ ...limits, signal: stop.signal }));
    await vi.advanceTimersByTimeAsync(100);
    stop.abort();
    await vi.advanceTimersByTimeAsync(10);
    const out = await pending;
    expect(out).toMatchObject({ error: true, aborted: true });
    expect(out.text).toMatch(/stopped while it waited for its turn/);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('counts the cap for the whole conversation, not for one page snapshot memo', async () => {
    globalThis.fetch = vi.fn(async () => ok());
    const conversation = {};
    const limits = { resendLimits: { perSecond: 10, cap: 1 }, conversation };
    expect((await tools.executeTool('resend_request', { id: '9:a' }, ctx({ ...limits, memo: {} }))).error).toBeFalsy();
    // Editing a message starts a new snapshot memo in the same chat: the count goes on.
    const second = await tools.executeTool('resend_request', { id: '9:a' }, ctx({ ...limits, memo: {} }));
    expect(second.error).toBe(true);
    expect(second.text).toMatch(/limit of 1 resend/);
  });
});
