import { describe, expect, it } from 'vitest';
import { buildFixedHeaderRule, checkFixedHeaders, FIXED_HEADERS_RULE_ID, normalizeFixedHeaders, scopeFilter, type FixedHeaders } from '../../src/lib/browser/fixed-headers';

const cfg = (over: Partial<FixedHeaders> = {}): FixedHeaders => ({ enabled: true, scope: 'api.shop.test', headers: [{ name: 'X-Debug', value: '1' }], ...over });

describe('scopeFilter', () => {
  it('turns a host, with or without a port, into a filter anchored to that host', () => {
    expect(scopeFilter('api.shop.test')).toBe('||api.shop.test^');
    expect(scopeFilter('localhost:3000')).toBe('||localhost:3000^');
    expect(scopeFilter('127.0.0.1:8080')).toBe('||127.0.0.1:8080^');
  });

  it('accepts a pasted address or a *. pattern and keeps only the host', () => {
    expect(scopeFilter('https://API.Shop.test/v1/items?x=1')).toBe('||api.shop.test^');
    expect(scopeFilter('http://localhost:5173/')).toBe('||localhost:5173^');
    expect(scopeFilter('*.shop.test')).toBe('||shop.test^');
  });

  it('refuses an empty scope and anything that would reach every site', () => {
    for (const bad of ['', '  ', '*', '*.*', 'http://', 'a b.test', 'shop.test/path^', '<all_urls>', 'com', '*.com', 'shop.test:0', 'shop.test:99999', 'https://u:p@shop.test/', 'shop.test.', '[::1]:3000', 'shop.test|', '||shop.test^']) expect(scopeFilter(bad)).toBeNull();
  });

  it('allows a single-label host only for localhost', () => {
    expect(scopeFilter('localhost')).toBe('||localhost^');
    expect(scopeFilter('intranet')).toBeNull();
  });
});

describe('checkFixedHeaders', () => {
  it('passes a scope with at least one well-formed header', () => {
    expect(checkFixedHeaders(cfg())).toBeNull();
  });

  it('names what is wrong', () => {
    expect(checkFixedHeaders(cfg({ scope: '' }))).toMatch(/범위|scope/i);
    expect(checkFixedHeaders(cfg({ headers: [] }))).toMatch(/헤더|header/i);
    expect(checkFixedHeaders(cfg({ headers: [{ name: 'Bad Name', value: '1' }] }))).toContain('Bad Name');
    expect(checkFixedHeaders(cfg({ headers: [{ name: 'X-A', value: 'a\r\nX-B: b' }] }))).toContain('X-A');
    expect(checkFixedHeaders(cfg({ headers: [{ name: 'Host', value: 'evil.test' }] }))).toContain('Host');
  });
});

describe('buildFixedHeaderRule', () => {
  it('sets every header on requests to the scope, but not on the extension’s own requests', () => {
    const rule = buildFixedHeaderRule(cfg({ headers: [{ name: 'X-Debug', value: '1' }, { name: 'Authorization', value: 'Bearer t' }] }), 'ext-id', ['main_frame', 'xmlhttprequest']);
    expect(rule).toEqual({
      id: FIXED_HEADERS_RULE_ID,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'X-Debug', operation: 'set', value: '1' },
          { header: 'Authorization', operation: 'set', value: 'Bearer t' },
        ],
      },
      condition: { urlFilter: '||api.shop.test^', resourceTypes: ['main_frame', 'xmlhttprequest'], excludedInitiatorDomains: ['ext-id'] },
    });
  });

  it('builds nothing when switched off or not valid', () => {
    expect(buildFixedHeaderRule(cfg({ enabled: false }), 'ext-id', ['main_frame'])).toBeNull();
    expect(buildFixedHeaderRule(cfg({ scope: '*' }), 'ext-id', ['main_frame'])).toBeNull();
    expect(buildFixedHeaderRule(cfg({ headers: [] }), 'ext-id', ['main_frame'])).toBeNull();
  });
});

describe('normalizeFixedHeaders', () => {
  it('reads what was stored and drops what is not a header', () => {
    expect(normalizeFixedHeaders({ enabled: true, scope: ' shop.test ', headers: [{ name: 'X-A', value: '1' }, { name: 3 }, null] })).toEqual({ enabled: true, scope: 'shop.test', headers: [{ name: 'X-A', value: '1' }] });
  });

  it('starts switched off and empty', () => {
    expect(normalizeFixedHeaders(undefined)).toEqual({ enabled: false, scope: '', headers: [] });
    expect(normalizeFixedHeaders('nope')).toEqual({ enabled: false, scope: '', headers: [] });
  });
});
