import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { NetEntry } from '../../src/lib/browser/network';

type Mod = typeof import('../../src/lib/agent/request-tools');
let m: Mod;

beforeAll(async () => {
  vi.stubGlobal('chrome', { debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } }, tabs: { onCreated: { addListener: () => {} } } });
  m = await import('../../src/lib/agent/request-tools');
});

const entry = (over: Partial<NetEntry> = {}): NetEntry => ({
  key: 'r1',
  requestId: 'r1',
  tabId: 1,
  method: 'GET',
  url: 'https://shop.test/api/items?token=abc123secret',
  resourceType: 'Fetch',
  startedAt: 100,
  endedAt: 150,
  requestHeaders: { Cookie: 'session=abc', Accept: 'application/json' },
  status: 200,
  responseHeaders: { 'Content-Type': 'application/json', 'X-Trace': 't-1' },
  mimeType: 'application/json',
  responseBody: '{"items":[1,2],"password":"hunter2"}',
  ...over,
});

const log = (): NetEntry[] => [
  entry({ key: 'doc', resourceType: 'Document', url: 'https://shop.test/', startedAt: 10 }),
  entry({ key: 'img', resourceType: 'Image', url: 'https://shop.test/logo.png', startedAt: 20 }),
  entry({ key: 'ok', startedAt: 30 }),
  entry({ key: 'post', method: 'POST', url: 'https://shop.test/api/order', status: 500, startedAt: 40, postData: '{"qty":1}' }),
  entry({ key: 'gone', url: 'https://shop.test/api/coupon', status: 404, startedAt: 50 }),
  entry({ key: 'dead', url: 'https://cdn.test/x.json', status: undefined, failed: true, errorText: 'net::ERR_FAILED', startedAt: 60 }),
];

describe('filterRequests', () => {
  it('lists newest first and leaves static files out unless every type is asked for', () => {
    expect(m.filterRequests(log(), {}).map((e) => e.key)).toEqual(['dead', 'gone', 'post', 'ok', 'doc']);
    expect(m.filterRequests(log(), { type: 'all' }).map((e) => e.key)).toContain('img');
    expect(m.filterRequests(log(), { type: 'api' }).map((e) => e.key)).not.toContain('doc');
    expect(m.filterRequests(log(), { type: 'doc' }).map((e) => e.key)).toEqual(['doc']);
  });

  it('filters by part of the address, method and status', () => {
    expect(m.filterRequests(log(), { query: '/API/order' }).map((e) => e.key)).toEqual(['post']);
    expect(m.filterRequests(log(), { method: 'post' }).map((e) => e.key)).toEqual(['post']);
    expect(m.filterRequests(log(), { status: 'error' }).map((e) => e.key)).toEqual(['dead', 'gone', 'post']);
    expect(m.filterRequests(log(), { status: '4xx' }).map((e) => e.key)).toEqual(['gone']);
    expect(m.filterRequests(log(), { status: '5xx' }).map((e) => e.key)).toEqual(['post']);
    expect(m.filterRequests(log(), { status: '200' }).map((e) => e.key)).toEqual(['ok', 'doc']);
    expect(m.filterRequests(log(), { status: 'failed' }).map((e) => e.key)).toEqual(['dead']);
  });
});

describe('listRequestsText', () => {
  it('gives one line per request with its id, and says how to get the next page', () => {
    const text = m.listRequestsText(log(), { limit: 2 }, []);
    const lines = text.split('\n');
    expect(lines[0]).toBe('Requests 1-2 of 5, newest first. Next page: offset=2.');
    expect(lines[1]).toContain('[dead] GET FAILED');
    expect(lines[2]).toContain('[gone] GET 404');
    expect(lines).toHaveLength(3);
    expect(m.listRequestsText(log(), { limit: 2, offset: 4 }, []).split('\n')[0]).toBe('Requests 5-5 of 5, newest first.');
  });

  it('hides secrets in addresses unless the site is one the user opened up', () => {
    expect(m.listRequestsText(log(), { query: 'items' }, [])).not.toContain('abc123secret');
    expect(m.listRequestsText(log(), { query: 'items' }, ['shop.test'])).toContain('abc123secret');
  });

  it('says so when nothing matches or the page is past the end', () => {
    expect(m.listRequestsText(log(), { query: 'nothing-like-this' }, [])).toMatch(/^No matching requests/);
    expect(m.listRequestsText(log(), { offset: 50 }, [])).toMatch(/only 5/);
  });
});

describe('requestDetailText', () => {
  it('gives every header and the whole bodies, with secrets hidden', () => {
    const text = m.requestDetailText(entry({ method: 'POST', postData: '{"qty":1,"token":"zzz"}' }), { raw: false });
    expect(text).toContain('X-Trace: t-1');
    expect(text).toContain('Accept: application/json');
    expect(text).toContain('"qty": 1');
    expect(text).toContain('"items"');
    for (const secret of ['session=abc', 'hunter2', 'abc123secret', 'zzz']) expect(text).not.toContain(secret);
  });

  it('gives everything as it was sent for a site the user opened up, still hiding typed vault values', () => {
    const text = m.requestDetailText(entry(), { raw: true, mask: (s) => s.replaceAll('hunter2', '••••') });
    expect(text).toContain('session=abc');
    expect(text).toContain('abc123secret');
    expect(text).not.toContain('hunter2');
    expect(text).toMatch(/^Shown unmasked/);
  });

  it('cuts a body that is too long and says how long it was', () => {
    const text = m.requestDetailText(entry({ mimeType: 'text/plain', responseBody: 'x'.repeat(30_000) }), { raw: false, maxBody: 1000 });
    expect(text).toContain('… (30000 chars');
    expect(text.length).toBeLessThan(2500);
  });
});

describe('isRawSite', () => {
  it('matches the host and its subdomains, and a port only when one was written', () => {
    expect(m.isRawSite('https://api.shop.test/x', ['shop.test'])).toBe(true);
    expect(m.isRawSite('https://shop.test/x', [' Shop.Test '])).toBe(true);
    expect(m.isRawSite('https://notshop.test/x', ['shop.test'])).toBe(false);
    expect(m.isRawSite('http://localhost:3000/x', ['localhost:3000'])).toBe(true);
    expect(m.isRawSite('http://localhost:4000/x', ['localhost:3000'])).toBe(false);
    expect(m.isRawSite('not a url', ['shop.test'])).toBe(false);
    expect(m.isRawSite('https://shop.test/x', [])).toBe(false);
    // A pasted address or a *. pattern names its host; a bare top-level name opens nothing up.
    expect(m.isRawSite('https://api.shop.test/x', ['https://shop.test/admin'])).toBe(true);
    expect(m.isRawSite('https://api.shop.test/x', ['*.shop.test'])).toBe(true);
    expect(m.isRawSite('https://shop.com/x', ['com'])).toBe(false);
    expect(m.isRawSite('https://shop.com/x', ['*'])).toBe(false);
  });
});

describe('savedRunsText', () => {
  it('lists the saved sets with the id to ask for', () => {
    const text = m.savedRunsText([{ id: 'abc', title: '결제', suiteName: '쇼핑몰', savedAt: Date.UTC(2026, 11, 9, 3, 0), status: 'fail', requestCount: 12, consoleCount: 2, bytes: 1000 }]);
    expect(text).toContain('[abc] 쇼핑몰 · 결제 · fail · 12 requests, 2 console · 2026-12-09T03:00');
    expect(m.savedRunsText([])).toMatch(/^No saved runs/);
  });
});
