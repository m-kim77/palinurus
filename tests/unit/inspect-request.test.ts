import { describe, expect, it } from 'vitest';
import type { NetEntry } from '../../src/lib/browser/network';
import { inspectRequestText } from '../../src/lib/agent/inspect-request';
import type { MaskContext } from '../../src/lib/mask';

const ctx = (rawSites: string[] = [], mask?: (s: string) => string): MaskContext => ({ rawSites, mask });
const CANARY = 'cnryZ3xC5vB7nM1q';

const entry = (over: Partial<NetEntry>): NetEntry => ({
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

const log = (): NetEntry[] => [
  entry({ key: 'a', url: 'http://shop.test/', method: 'GET', resourceType: 'Document', status: 200, postData: undefined, responseBody: '<html>' }),
  entry({ key: 'b' }),
  entry({ key: 'c', tabId: 2 }),
  entry({ key: 'd', url: 'http://shop.test/x.png', resourceType: 'Image', status: 404 }),
];

describe('inspect_request', () => {
  it('finds by url part, status or "error" and describes a request', () => {
    const text = inspectRequestText(log(), 1, '/api/coupon', ctx());
    expect(text).toContain('POST http://shop.test/api/coupon');
    expect(text).toContain('Status: 500 Internal Server Error');
    expect(text).toContain('Content-Type: application/json');
    expect(text).not.toContain('X-Other');
    expect(text).toContain('Request body:\n{"code":"WELCOME10"}');
    expect(text).toContain('Response body:\n{"error":"Internal Server Error"}');
    expect(inspectRequestText(log(), 1, '500', ctx())).toContain('api/coupon');
    expect(inspectRequestText(log(), 1, 'error', ctx())).not.toContain('GET http://shop.test/\n');
    expect(inspectRequestText(log(), 1, '', ctx()).split('\n---\n').length).toBe(2);
  });

  it('never passes credentials to the model, however short', () => {
    const text = inspectRequestText(
      [
        entry({
          url: 'http://shop.test/api/login?next=/home&access_token=abc123',
          requestHeaders: { 'Content-Type': 'application/json', Authorization: 'Bearer abc', Cookie: 'sid=1' },
          postData: '{"email":"a@b.c","password":"hunter2","nested":{"apiKey":"k-1"}}',
          responseHeaders: { 'set-cookie': 'sid=2' },
          responseBody: '{"ok":true,"token":"t-9"}',
        }),
      ],
      1,
      '',
      ctx(),
    );
    for (const secret of ['abc123', 'Bearer abc\n', 'sid=1', 'hunter2', 'k-1', 'sid=2', 't-9']) expect(text).not.toContain(secret);
    expect(text).toContain('Authorization: Bearer (redacted, 10 chars)');
    expect(text).toContain('"email":"a@b.c"');
    expect(text).toContain('next=%2Fhome');
  });

  it('a query that is part of a hidden value finds nothing, and is not echoed unmasked', () => {
    const list = [entry({ key: 'b', url: `http://shop.test/api?token=${CANARY}` })];
    expect(inspectRequestText(list, 1, CANARY.slice(0, 8), ctx())).toMatch(/^No matching requests/);
    const echoed = inspectRequestText(list, 1, `?api_key=${CANARY}`, ctx());
    expect(echoed).not.toContain(CANARY);
  });

  it('masks before cutting a body, typed secrets included', () => {
    const body = `${'x'.repeat(1490)}${CANARY}`;
    const text = inspectRequestText([entry({ responseBody: body, mimeType: 'text/plain' })], 1, '', ctx([], (s) => s.replaceAll(CANARY, '••••')));
    expect(text).not.toContain(CANARY.slice(0, 7));
  });
});
