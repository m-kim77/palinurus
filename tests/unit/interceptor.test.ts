import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';

type Listener = (source: { tabId?: number }, method: string, params: unknown) => void;
const events: Listener[] = [];
const detaches: ((source: { tabId?: number }, reason: string) => void)[] = [];
const sent: { tabId: number; method: string; params: Record<string, unknown> }[] = [];
let failNext = '';
let failMessage = 'boom';
let failAll = '';
let attaches = 0;

vi.stubGlobal('chrome', {
  debugger: {
    onEvent: { addListener: (l: Listener) => events.push(l) },
    onDetach: { addListener: (l: (typeof detaches)[number]) => detaches.push(l) },
    attach: async () => {
      attaches += 1;
    },
    detach: async () => {},
    sendCommand: async (source: { tabId: number }, method: string, params: Record<string, unknown> = {}) => {
      if (failAll && method === failAll) throw new Error('Timed out');
      if (failNext && method === failNext) {
        failNext = '';
        throw new Error(failMessage);
      }
      sent.push({ tabId: source.tabId, method, params });
      return {};
    },
  },
});

const { Interceptor } = await import('../../src/lib/intercept/interceptor');
const { debuggerManager } = await import('../../src/lib/browser/debugger');

const TAB = 7;
const fetchCalls = () => sent.filter((c) => c.method.startsWith('Fetch.'));
const pause = (id: string, url: string, over: object = {}, tabId = TAB) =>
  events.forEach((l) => l({ tabId }, 'Fetch.requestPaused', { requestId: id, resourceType: 'XHR', request: { url, method: 'GET', headers: { Accept: '*/*' } }, ...over }));
const cfg = (over: object = {}) => ({ scope: 'shop.test', kinds: ['xhr' as const], autoPassSec: 30, ...over });
const flush = () => new Promise((r) => setTimeout(r, 0));

let ic: InstanceType<typeof Interceptor>;

beforeEach(() => {
  setLang('ko');
  sent.length = 0;
  failNext = '';
  failMessage = 'boom';
  failAll = '';
  ic = new Interceptor();
});

afterEach(async () => {
  vi.useRealTimers();
  await ic.stop();
  await debuggerManager.detach(TAB);
});

describe('switching on', () => {
  it('refuses without a scope that names one site, and sends nothing to the browser', async () => {
    await expect(ic.start(TAB, cfg({ scope: '' }))).rejects.toThrow(/범위/);
    await expect(ic.start(TAB, cfg({ scope: '*' }))).rejects.toThrow(/사이트 하나/);
    expect(fetchCalls()).toEqual([]);
    expect(ic.state.on).toBe(false);
  });

  it('enables interception for the patterns of the scope only', async () => {
    await ic.start(TAB, cfg());
    const enable = fetchCalls().find((c) => c.method === 'Fetch.enable');
    expect((enable!.params.patterns as { urlPattern: string }[]).every((p) => p.urlPattern.includes('shop.test'))).toBe(true);
    expect(ic.state).toMatchObject({ on: true, tabId: TAB });
  });
});

describe('a paused request', () => {
  it('waits in the queue when it is in scope', async () => {
    await ic.start(TAB, cfg());
    pause('r1', 'https://shop.test/api/a');
    expect(ic.state.queue.map((q) => q.id)).toEqual(['r1']);
    expect(fetchCalls().some((c) => c.method === 'Fetch.continueRequest')).toBe(false);
  });

  it('is let through at once when its real host is outside the scope, or it is a response', async () => {
    await ic.start(TAB, cfg());
    pause('r2', 'https://evil.test/?u=https://shop.test/x');
    pause('r3', 'https://shop.test/api/a', { responseStatusCode: 200 });
    await flush();
    expect(ic.state.queue).toEqual([]);
    expect(fetchCalls().filter((c) => c.method === 'Fetch.continueRequest').map((c) => c.params.requestId)).toEqual(['r2', 'r3']);
  });

  it('of another tab is not ours', async () => {
    await ic.start(TAB, cfg());
    pause('r9', 'https://shop.test/api/a', {}, 99);
    await flush();
    expect(ic.state.queue).toEqual([]);
    expect(fetchCalls().some((c) => c.params.requestId === 'r9')).toBe(false);
  });

  it('goes out changed, unchanged, or not at all, as the user says', async () => {
    await ic.start(TAB, cfg());
    pause('a', 'https://shop.test/api/a');
    pause('b', 'https://shop.test/api/b');
    pause('c', 'https://shop.test/api/c');
    const a = ic.state.queue[0];
    await ic.send('a', { method: a.method, url: 'https://shop.test/api/a?x=1', headers: 'Accept: */*', body: '' });
    await ic.send('b');
    await ic.drop('c');
    const calls = fetchCalls().filter((c) => c.method !== 'Fetch.enable');
    expect(calls).toEqual([
      { tabId: TAB, method: 'Fetch.continueRequest', params: { requestId: 'a', url: 'https://shop.test/api/a?x=1' } },
      { tabId: TAB, method: 'Fetch.continueRequest', params: { requestId: 'b' } },
      { tabId: TAB, method: 'Fetch.failRequest', params: { requestId: 'c', errorReason: 'BlockedByClient' } },
    ]);
    expect(ic.state.queue).toEqual([]);
  });

  it('stays in the queue when an edit cannot be sent', async () => {
    await ic.start(TAB, cfg());
    pause('a', 'https://shop.test/api/a');
    await expect(ic.send('a', { method: 'GET', url: 'javascript:1', headers: '', body: '' })).rejects.toThrow();
    expect(ic.state.queue.map((q) => q.id)).toEqual(['a']);
  });

  it('comes back into the queue when the browser refuses how it was sent', async () => {
    await ic.start(TAB, cfg());
    pause('a', 'https://shop.test/api/a');
    pause('b', 'https://shop.test/api/b');
    failNext = 'Fetch.continueRequest';
    failMessage = 'Invalid header: X Bad';
    await expect(ic.send('a')).rejects.toThrow(/Invalid header/);
    expect(ic.state.queue.map((q) => q.id)).toEqual(['a', 'b']);
    await ic.send('a');
    expect(ic.state.queue.map((q) => q.id)).toEqual(['b']);
  });

  it('stays where it is, with its edit, while the browser has not taken the command', async () => {
    await ic.start(TAB, cfg());
    pause('a', 'https://shop.test/api/a');
    const sending = ic.send('a');
    expect(ic.state.queue.map((q) => q.id)).toEqual(['a']);
    // A second press while the first is on its way does nothing.
    await ic.drop('a');
    await sending;
    expect(fetchCalls().filter((c) => c.method === 'Fetch.failRequest')).toEqual([]);
    expect(ic.state.queue).toEqual([]);
  });

  it('that should pass but the browser will not let go is shown, not left waiting unseen', async () => {
    await ic.start(TAB, cfg());
    failAll = 'Fetch.continueRequest';
    pause('out', 'https://evil.test/x');
    await flush();
    await flush();
    expect(ic.state.queue.map((q) => q.id)).toEqual(['out']);
    failAll = '';
    await ic.send('out');
    expect(ic.state.queue).toEqual([]);
  });

  it('is never answered on a session it was not held in: a lost session is not attached again', async () => {
    await ic.start(TAB, cfg());
    pause('a', 'https://shop.test/api/a');
    failNext = 'Fetch.continueRequest';
    failMessage = 'Debugger is not attached to the tab with id: 7.';
    attaches = 0;
    await ic.send('a');
    expect(attaches).toBe(0);
    expect(ic.state).toMatchObject({ on: false, queue: [] });
    expect(ic.state.note).toBeTruthy();
  });

  it('is forgotten when the browser no longer has it', async () => {
    await ic.start(TAB, cfg());
    pause('a', 'https://shop.test/api/a');
    failNext = 'Fetch.failRequest';
    failMessage = 'Invalid InterceptionId.';
    await ic.drop('a');
    expect(ic.state.queue).toEqual([]);
  });

  it('is let through by itself after the waiting time, when that option is on', async () => {
    vi.useFakeTimers();
    await ic.start(TAB, cfg({ autoPassSec: 10 }));
    pause('a', 'https://shop.test/api/a');
    await vi.advanceTimersByTimeAsync(9_000);
    expect(ic.state.queue).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(ic.state.queue).toEqual([]);
    expect(ic.state.autoPassed).toBe(1);
    expect(fetchCalls().some((c) => c.method === 'Fetch.continueRequest' && c.params.requestId === 'a')).toBe(true);
  });

  it('waits for the user for as long as it takes when the option is off', async () => {
    vi.useFakeTimers();
    await ic.start(TAB, cfg({ autoPassSec: 0 }));
    pause('a', 'https://shop.test/api/a');
    await vi.advanceTimersByTimeAsync(600_000);
    expect(ic.state.queue).toHaveLength(1);
  });
});

describe('switching on and off across each other', () => {
  it('a stop asked for while it is still switching on is not lost', async () => {
    const starting = ic.start(TAB, cfg());
    const stopping = ic.stop();
    await Promise.all([starting, stopping]);
    expect(ic.state.on).toBe(false);
    expect(fetchCalls().map((c) => c.method)).toEqual(['Fetch.enable', 'Fetch.disable']);
  });

  it('two starts leave one interception and one watch on the session', async () => {
    vi.useFakeTimers();
    await Promise.all([ic.start(TAB, cfg({ autoPassSec: 0 })), ic.start(TAB, cfg({ autoPassSec: 0 }))]);
    sent.length = 0;
    await vi.advanceTimersByTimeAsync(3_100);
    expect(sent.filter((c) => c.method === 'Runtime.evaluate')).toHaveLength(1);
    expect(ic.state.on).toBe(true);
  });

  it('a start the browser did not answer leaves nothing enabled and nothing held', async () => {
    failNext = 'Fetch.enable';
    await expect(ic.start(TAB, cfg())).rejects.toThrow('boom');
    expect(ic.state.on).toBe(false);
    expect(fetchCalls().map((c) => c.method)).toEqual(['Fetch.disable']);
  });

  it('a request held while it is switching off is let through, not left waiting', async () => {
    await ic.start(TAB, cfg());
    const stopping = ic.stop();
    pause('late', 'https://shop.test/api/late');
    await stopping;
    await flush();
    expect(ic.state.queue).toEqual([]);
    expect(fetchCalls().some((c) => c.method === 'Fetch.continueRequest' && c.params.requestId === 'late')).toBe(true);
  });

  it('a request of a tab it never touched is left alone, on or off', async () => {
    pause('x', 'https://shop.test/api/x', {}, 99);
    await flush();
    expect(fetchCalls()).toEqual([]);
  });
});

describe('switching off', () => {
  it('lets every waiting request through and disables interception', async () => {
    await ic.start(TAB, cfg());
    pause('a', 'https://shop.test/api/a');
    pause('b', 'https://shop.test/api/b');
    await ic.stop();
    const methods = fetchCalls().map((c) => c.method);
    expect(methods.filter((m) => m === 'Fetch.continueRequest')).toHaveLength(2);
    expect(methods[methods.length - 1]).toBe('Fetch.disable');
    expect(ic.state).toMatchObject({ on: false, queue: [] });
  });

  it('still ends up off when the browser no longer answers', async () => {
    await ic.start(TAB, cfg());
    failNext = 'Fetch.disable';
    await ic.stop();
    expect(ic.state.on).toBe(false);
  });

  it('happens by itself when the debugger leaves the tab', async () => {
    await ic.start(TAB, cfg());
    pause('a', 'https://shop.test/api/a');
    detaches.forEach((l) => l({ tabId: TAB }, 'target_closed'));
    expect(ic.state).toMatchObject({ on: false, queue: [] });
    expect(ic.state.note).toBeTruthy();
    ic.dismissNote();
    expect(ic.state.note).toBeUndefined();
  });

  it('happens when the session with the tab is found gone without a word from the browser', async () => {
    vi.useFakeTimers();
    await ic.start(TAB, cfg({ autoPassSec: 0 }));
    pause('a', 'https://shop.test/api/a');
    failNext = 'Runtime.evaluate';
    failMessage = 'Debugger is not attached to the tab with id: 7.';
    await vi.advanceTimersByTimeAsync(3_500);
    expect(ic.state).toMatchObject({ on: false, queue: [] });
    expect(ic.state.note).toBeTruthy();
  });

  it('tells its listeners about every change', async () => {
    const seen: boolean[] = [];
    ic.subscribe(() => seen.push(ic.state.on));
    await ic.start(TAB, cfg());
    await ic.stop();
    expect(seen).toContain(true);
    expect(seen[seen.length - 1]).toBe(false);
  });
});
