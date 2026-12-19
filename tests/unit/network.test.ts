import { describe, expect, it, vi } from 'vitest';

const detached = vi.hoisted(() => ({ fire: (_tabId: number) => {} }));
vi.stubGlobal('chrome', {
  debugger: {
    onEvent: { addListener: () => {} },
    onDetach: { addListener: (f: (source: { tabId: number }, reason: string) => void) => void (detached.fire = (tabId) => f({ tabId }, 'target_closed')) },
  },
});
const { NetworkLog } = await import('../../src/lib/browser/network');
const { redactBody, redactHeader, redactUrl } = await import('../../src/lib/browser/redact');

describe('noise requests', async () => {
  const { isNoiseRequest } = await import('../../src/lib/browser/network');
  it('ignores favicon lookups but nothing else', () => {
    expect(isNoiseRequest('http://x/favicon.ico')).toBe(true);
    expect(isNoiseRequest('http://x/favicon.ico?v=2')).toBe(true);
    expect(isNoiseRequest('http://x/api/favicon.icon')).toBe(false);
    expect(isNoiseRequest('http://x/api/orders')).toBe(false);
    // Blocked/unresolvable third-party trackers are noise; the same failure on the site's own host is not.
    expect(isNoiseRequest('https://t.optimizely.com/event', { errorText: 'net::ERR_NAME_NOT_RESOLVED', pageUrl: 'https://shop.example/' })).toBe(true);
    expect(isNoiseRequest('https://shop.example/api', { errorText: 'net::ERR_NAME_NOT_RESOLVED', pageUrl: 'https://shop.example/' })).toBe(false);
    expect(isNoiseRequest('https://t.optimizely.com/event', { errorText: 'net::ERR_CONNECTION_REFUSED', pageUrl: 'https://shop.example/' })).toBe(false);
    // A third-party beacon cancelled by the navigation is noise; the site's own cancelled request may be a bug.
    expect(isNoiseRequest('https://submit.backtrace.io/u/t/json', { errorText: 'canceled', pageUrl: 'https://shop.example/' })).toBe(true);
    expect(isNoiseRequest('https://shop.example/api/save', { errorText: 'net::ERR_ABORTED', pageUrl: 'https://shop.example/' })).toBe(false);
  });
});

describe('secrets in request descriptions', () => {
  it('redacts form bodies and leaves other text alone', () => {
    expect(redactBody('user=me&pass=1234&csrf_token=x')).toBe('user=me&pass=(redacted)&csrf_token=(redacted)');
    expect(redactBody('{"code":"WELCOME10"}')).toBe('{"code":"WELCOME10"}');
    expect(redactBody('{\n  "shipping": "fast"\n}')).toBe('{\n  "shipping": "fast"\n}');
    expect(redactBody('<html>password</html>')).toBe('<html>password</html>');
    expect(redactHeader('Content-Type', 'text/html')).toBe('text/html');
  });
});

describe('requests during an action', () => {
  it('belong to the action only when they come from its tab', () => {
    const log = new NetworkLog();
    const send = (tabId: number, requestId: string, url: string) =>
      (log as any).handle(tabId, 'Network.requestWillBeSent', { requestId, type: 'Fetch', request: { method: 'GET', url, headers: {} } });
    const id = log.beginAction('Click [3]', 1);
    send(1, 'a', 'http://shop.test/api/cart');
    send(2, 'b', 'http://other.test/api/poll');
    log.endAction(id);
    expect(log.entries.map((e) => e.actionId)).toEqual([id, undefined]);
    const text = log.summarizeAction(id, 1);
    expect(text).toContain('/api/cart');
    expect(text).not.toContain('other.test');
  });
});

describe('a debugger detach during an action', () => {
  it('keeps the action, so the requests after the reconnect are still reported', () => {
    const log = new NetworkLog();
    const send = (requestId: string, url: string) =>
      (log as any).handle(1, 'Network.requestWillBeSent', { requestId, type: 'Fetch', request: { method: 'GET', url, headers: {} } });
    const id = log.beginAction('Click [3]', 1);
    send('a', 'http://shop.test/api/before');
    detached.fire(1);
    send('b', 'http://shop.test/api/after');
    log.endAction(id);
    expect(log.entries.map((e) => e.actionId)).toEqual([id, id]);
  });
});

describe('requests listed after an action', () => {
  it('do not show the values of token-like query parameters', () => {
    const log = new NetworkLog();
    const id = log.beginAction('Click [1]', 1);
    (log as any).handle(1, 'Network.requestWillBeSent', { requestId: 'r', type: 'Fetch', request: { method: 'GET', url: 'http://shop.test/api/me?token=s3cret&page=2', headers: {} } });
    const text = log.summarizeAction(id, 1);
    expect(text).not.toContain('s3cret');
    expect(text).toContain('page=2');
  });
});

describe('redactUrl', () => {
  it('hides secret query values, userinfo and secret values in the fragment', () => {
    const out = redactUrl('https://bob:pw123@shop.test/cb?page=2&token=abc#access_token=zzz&state=ok');
    expect(out).not.toContain('pw123');
    expect(out).not.toContain('bob');
    expect(out).not.toContain('abc');
    expect(out).not.toContain('zzz');
    expect(out).toContain('page=2');
    expect(out).toContain('state=ok');
  });

  it('returns a URL without secrets, and text that is not a URL, unchanged', () => {
    expect(redactUrl('https://shop.test/a?page=2#section')).toBe('https://shop.test/a?page=2#section');
    expect(redactUrl('not a url')).toBe('not a url');
  });
});


describe('socket frames in the network log', () => {
  const feed = (log: InstanceType<typeof NetworkLog>, method: string, params: object) => (log as unknown as { handle: (t: number, m: string, p: object) => void }).handle(4, method, params);

  it('records a WebSocket as a request with its frames, and its close', () => {
    const log = new NetworkLog();
    feed(log, 'Network.webSocketCreated', { requestId: 'w1', url: 'ws://chat.test/s' });
    feed(log, 'Network.webSocketHandshakeResponseReceived', { requestId: 'w1', response: { status: 101, statusText: 'Switching Protocols', headers: { Upgrade: 'websocket' } } });
    feed(log, 'Network.webSocketFrameSent', { requestId: 'w1', response: { opcode: 1, payloadData: 'ping' } });
    feed(log, 'Network.webSocketFrameReceived', { requestId: 'w1', response: { opcode: 1, payloadData: 'pong' } });
    feed(log, 'Network.webSocketClosed', { requestId: 'w1' });
    expect(log.entries[0]).toMatchObject({ requestId: 'w1', resourceType: 'WebSocket', method: 'GET', url: 'ws://chat.test/s', status: 101 });
    expect(log.entries[0].endedAt).toBeTypeOf('number');
    const [c] = log.frames.list(4);
    expect(c.frames.map((f) => f.text)).toEqual(['ping', 'pong']);
    expect(c.closedAt).toBeTypeOf('number');
  });

  it('records server-sent events on an EventSource request', () => {
    const log = new NetworkLog();
    feed(log, 'Network.requestWillBeSent', { requestId: 'e1', type: 'EventSource', request: { method: 'GET', url: 'http://x.test/events', headers: {} } });
    feed(log, 'Network.eventSourceMessageReceived', { requestId: 'e1', eventName: 'tick', data: '{"n":1}' });
    expect(log.frames.list(4)[0]).toMatchObject({ kind: 'sse', url: 'http://x.test/events' });
    expect(log.frames.list(4)[0].frames[0]).toMatchObject({ event: 'tick', text: '{"n":1}' });
  });

  it('records nothing while recording is paused, and clear forgets frames', () => {
    const log = new NetworkLog();
    log.recording = false;
    feed(log, 'Network.webSocketCreated', { requestId: 'w1', url: 'ws://chat.test/s' });
    expect(log.frames.list(4)).toEqual([]);
    log.recording = true;
    feed(log, 'Network.webSocketCreated', { requestId: 'w2', url: 'ws://chat.test/s' });
    log.clear();
    expect(log.frames.list(4)).toEqual([]);
  });
});

it('retains only short one-based locations from the request event', () => {
  const log = new NetworkLog();
  (log as any).handle(1, 'Network.requestWillBeSent', {
    requestId: 'source', type: 'Fetch', request: { method: 'GET', url: 'https://example.test/', headers: {} },
    initiator: { stack: { callFrames: [
      { url: 'https://example.test/assets/app.js?key=private#x', lineNumber: 0 },
      { url: 'data:text/javascript,private', lineNumber: 4 },
      { url: 'https://example.test/main.js', lineNumber: 7 },
    ] } },
  });
  expect(log.entries[0].initiator).toEqual(['app.js:1', 'main.js:8']);
});
