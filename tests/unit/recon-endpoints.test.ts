import { describe, expect, it } from 'vitest';
import type { NetEntry } from '../../src/lib/browser/network';
import { buildEndpointMap, endpointMapText, templatePath } from '../../src/lib/recon/endpoints';

describe('templatePath', () => {
  it.each([
    ['/api/users/123', '/api/users/{id}'],
    ['/api/users/0f8fad5b-d9cb-469f-a165-70867728950e/orders', '/api/users/{id}/orders'],
    ['/files/5f2b6c8e9a1d4e3f2b6c8e9a', '/files/{id}'],
    ['/s/AbCdEf1234567890XyZaBcDeF', '/s/{id}'],
    ['/api/v1/products/search', '/api/v1/products/search'],
    ['/', '/'],
  ])('%s → %s', (path, tpl) => expect(templatePath(path)).toBe(tpl));
});

let n = 0;
const e = (over: Partial<NetEntry>): NetEntry => ({
  key: `k${++n}`,
  requestId: `k${n}`,
  tabId: 1,
  method: 'GET',
  url: 'https://shop.test/',
  resourceType: 'Fetch',
  startedAt: n,
  requestHeaders: {},
  status: 200,
  responseHeaders: { 'content-type': 'application/json; charset=utf-8' },
  ...over,
});

const log = (): NetEntry[] => [
  e({ key: 'doc', url: 'https://shop.test/', resourceType: 'Document', responseHeaders: { 'Content-Type': 'text/html' } }),
  e({ key: 'u1', url: 'https://shop.test/api/users/1?fields=name', requestHeaders: { Cookie: 'sid=SECRETVALUE' } }),
  e({ key: 'u2', url: 'https://shop.test/api/users/2?expand=orders', status: 404, requestHeaders: { Cookie: 'sid=SECRETVALUE' } }),
  e({ key: 'p1', method: 'POST', url: 'https://shop.test/api/orders', postData: '{"item":"SKU-1","qty":2,"card":"4111"}', requestHeaders: { Authorization: 'Bearer abc' } }),
  e({ key: 'f1', method: 'POST', url: 'https://shop.test/login', postData: 'user=kim&password=hunter2', responseHeaders: {} }),
  e({ key: 'img', url: 'https://shop.test/logo.png', resourceType: 'Image' }),
  e({ key: 'css', url: 'https://cdn.test/site.css', resourceType: 'Stylesheet' }),
  e({ key: 'x', url: 'https://cdn.test/api/ping', failed: true, status: undefined }),
];

describe('buildEndpointMap', () => {
  it('groups by host, method and template and never shows values', () => {
    const map = buildEndpointMap(log(), {});
    expect(map.staticCount).toBe(2);
    const users = map.endpoints.find((x) => x.template === '/api/users/{id}')!;
    expect(users).toMatchObject({ host: 'shop.test', method: 'GET', count: 2, statuses: ['200', '404'], query: ['expand', 'fields'], credentials: true, contentType: 'application/json' });
    expect(['u1', 'u2']).toContain(users.exampleId);
    const orders = map.endpoints.find((x) => x.template === '/api/orders')!;
    expect(orders).toMatchObject({ method: 'POST', bodyFields: ['card', 'item', 'qty'], credentials: true });
    expect(map.endpoints.find((x) => x.template === '/login')!.bodyFields).toEqual(['password', 'user']);
    expect(map.endpoints.find((x) => x.host === 'cdn.test')!.statuses).toEqual(['failed']);
    const text = endpointMapText(map, {});
    for (const secret of ['SECRETVALUE', 'hunter2', '4111', 'SKU-1', 'abc']) expect(text).not.toContain(secret);
  });

  it('includes static files on request and filters by host and path prefix', () => {
    expect(buildEndpointMap(log(), { includeStatic: true }).endpoints.map((x) => x.template)).toEqual(expect.arrayContaining(['/logo.png', '/site.css']));
    expect(buildEndpointMap(log(), { host: 'cdn.test' }).endpoints.map((x) => x.template)).toEqual(['/api/ping']);
    expect(buildEndpointMap(log(), { pathPrefix: '/api/users' }).endpoints.map((x) => x.template)).toEqual(['/api/users/{id}']);
  });
});

describe('endpointMapText', () => {
  it('pages through the endpoints and says it sent nothing', () => {
    const map = buildEndpointMap(log(), {});
    const first = endpointMapText(map, { limit: 2 });
    expect(first).toMatch(/Endpoints 1-2 of \d+/);
    expect(first).toContain('Next page: offset=2');
    expect(first).toMatch(/sends nothing|no request was sent/i);
    expect(first).toContain('2 static');
    expect(endpointMapText(map, { offset: 99 })).toMatch(/past the end/);
    expect(endpointMapText(buildEndpointMap([], {}), {})).toMatch(/No recorded requests/);
  });
});
