import { beforeEach, describe, expect, it } from 'vitest';
import { checkIntercept, continueParams, editOf, inScope, interceptPatterns, type PausedRequest } from '../../src/lib/intercept/rules';
import { setLang } from '../../src/lib/i18n';

beforeEach(() => setLang('ko'));

const cfg = (over: object = {}) => ({ scope: 'shop.test', kinds: ['xhr' as const], autoPassSec: 30, ...over });
const paused = (over: Partial<PausedRequest> = {}): PausedRequest => ({ id: 'r1', tabId: 7, method: 'POST', url: 'https://shop.test/api/cart', headers: { 'Content-Type': 'application/json', Cookie: 's=1' }, body: '{"n":1}', bodyKnown: true, resourceType: 'XHR', pausedAt: 0, ...over });

describe('checkIntercept', () => {
  it('needs a scope, and one that names a single site', () => {
    expect(checkIntercept(cfg({ scope: '' }))).toContain('범위');
    expect(checkIntercept(cfg({ scope: '*' }))).toContain('사이트 하나');
    expect(checkIntercept(cfg({ scope: 'com' }))).toContain('사이트 하나');
    expect(checkIntercept(cfg({ scope: 'https://shop.test/path' }))).toBeNull();
    expect(checkIntercept(cfg({ scope: 'localhost:3000' }))).toBeNull();
  });

  it('needs something to intercept', () => {
    expect(checkIntercept(cfg({ kinds: [] }))).toContain('종류');
  });

  it('keeps away from the practice pages of the aptitude test', () => {
    expect(checkIntercept(cfg({ scope: 'practice.palinurus.invalid' }))).toBeTruthy();
  });
});

describe('interceptPatterns', () => {
  it('names the site and its subdomains, for the chosen kinds only, at the request stage', () => {
    const p = interceptPatterns(cfg());
    expect(p.every((x) => x.requestStage === 'Request')).toBe(true);
    expect([...new Set(p.map((x) => x.resourceType))].sort()).toEqual(['Fetch', 'XHR']);
    expect(p.map((x) => x.urlPattern)).toContain('https://shop.test/*');
    expect(p.map((x) => x.urlPattern)).toContain('http://*.shop.test/*');
    expect(p.some((x) => x.urlPattern.startsWith('*'))).toBe(false);
  });

  it('keeps to the port when the scope names one', () => {
    const urls = interceptPatterns(cfg({ scope: 'localhost:3000' })).map((x) => x.urlPattern);
    expect(urls).toContain('http://localhost:3000/*');
    expect(urls.every((u) => u.includes(':3000/'))).toBe(true);
  });

  it('is empty for a scope that names no site', () => {
    expect(interceptPatterns(cfg({ scope: '*' }))).toEqual([]);
  });
});

describe('inScope', () => {
  it('is decided by the real host of the address, not by where the name appears in it', () => {
    expect(inScope('https://shop.test/api', 'shop.test')).toBe(true);
    expect(inScope('https://api.shop.test:8443/x', 'shop.test')).toBe(true);
    expect(inScope('https://evil.test/?u=https://shop.test/x', 'shop.test')).toBe(false);
    expect(inScope('https://evil.test/a.shop.test/x', 'shop.test')).toBe(false);
    expect(inScope('https://notshop.test/', 'shop.test')).toBe(false);
    expect(inScope('http://localhost:3000/x', 'localhost:3000')).toBe(true);
    expect(inScope('http://localhost:4000/x', 'localhost:3000')).toBe(false);
    expect(inScope('data:text/plain,x', 'shop.test')).toBe(false);
  });
});

describe('continueParams', () => {
  it('sends the request as it was when nothing was changed', () => {
    const p = paused();
    expect(continueParams(p, editOf(p))).toEqual({ ok: true, params: { requestId: 'r1' } });
  });

  it('sends only what was changed: address, method, headers, body', () => {
    const p = paused();
    const r = continueParams(p, { ...editOf(p), url: 'https://shop.test/api/cart?debug=1', body: '{"n":2}' });
    expect(r).toEqual({ ok: true, params: { requestId: 'r1', url: 'https://shop.test/api/cart?debug=1', postData: btoa('{"n":2}') } });
    const h = continueParams(p, { ...editOf(p), headers: 'Content-Type: application/json\nX-Debug: 1' });
    expect(h.ok && h.params.headers).toEqual([{ name: 'Content-Type', value: 'application/json' }, { name: 'X-Debug', value: '1' }]);
  });

  it('refuses an address that is not a web address, a broken header and a broken method', () => {
    const p = paused();
    expect(continueParams(p, { ...editOf(p), url: 'javascript:alert(1)' }).ok).toBe(false);
    expect(continueParams(p, { ...editOf(p), headers: 'no colon here' }).ok).toBe(false);
    expect(continueParams(p, { ...editOf(p), method: 'PO ST' }).ok).toBe(false);
  });

  it('never rewrites a body it was not shown in full', () => {
    const p = paused({ body: '', bodyKnown: false });
    const r = continueParams(p, { ...editOf(p), body: 'changed' });
    expect(r.ok && 'postData' in r.params).toBe(false);
  });
});
