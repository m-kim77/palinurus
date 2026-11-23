import { describe, expect, it, vi } from 'vitest';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
});
const { NetworkLog } = await import('../../src/lib/browser/network');

const entry = (over: object) => ({
  key: 'k',
  requestId: 'r',
  tabId: 1,
  method: 'POST',
  url: 'http://shop.test/api/coupon',
  resourceType: 'Fetch',
  startedAt: 0,
  requestHeaders: { 'Content-Type': 'application/json', 'X-Other': 'no' },
  postData: '{"code":"WELCOME10"}',
  status: 500,
  statusText: 'Internal Server Error',
  responseHeaders: { 'content-type': 'application/json' },
  responseBody: '{"error":"Internal Server Error"}',
  ...over,
});

describe('network log inspection', () => {
  it('finds by url part, status or "error" and describes a request', () => {
    const log = new NetworkLog();
    log.entries = [
      entry({ key: 'a', url: 'http://shop.test/', method: 'GET', resourceType: 'Document', status: 200, postData: undefined, responseBody: '<html>' }) as any,
      entry({ key: 'b' }) as any,
      entry({ key: 'c', tabId: 2 }) as any,
      entry({ key: 'd', url: 'http://shop.test/x.png', resourceType: 'Image', status: 404 }) as any,
    ];
    expect(log.find(1, '/api/coupon').map((e) => e.key)).toEqual(['b']);
    expect(log.find(1, '500').map((e) => e.key)).toEqual(['b']);
    expect(log.find(1, 'error').map((e) => e.key)).toEqual(['b']);
    expect(log.find(1, '').map((e) => e.key)).toEqual(['b', 'a']);
    const text = log.describe(log.entries[1]);
    expect(text).toContain('POST http://shop.test/api/coupon');
    expect(text).toContain('Status: 500 Internal Server Error');
    expect(text).toContain('Content-Type: application/json');
    expect(text).not.toContain('X-Other');
    expect(text).toContain('Request body:\n{"code":"WELCOME10"}');
    expect(text).toContain('Response body:\n{"error":"Internal Server Error"}');
  });
});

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
