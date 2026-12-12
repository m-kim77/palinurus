import { describe, expect, it } from 'vitest';
import { findingsText, HEADER_CHECKS, runHeaderChecks, type ObservedResponse, type Verdict } from '../../src/lib/recon/header-checks';

const doc = (headers: Record<string, string>, over: Partial<ObservedResponse> = {}): ObservedResponse => ({
  id: 'd1',
  url: 'https://shop.test/',
  resourceType: 'Document',
  status: 200,
  requestHeaders: {},
  responseHeaders: headers,
  pageUrl: 'https://shop.test/',
  ...over,
});
const api = (headers: Record<string, string>, over: Partial<ObservedResponse> = {}): ObservedResponse =>
  doc(headers, { id: 'a1', url: 'https://shop.test/api/me', resourceType: 'Fetch', ...over });

function verdicts(check: string, r: ObservedResponse): Verdict[] {
  const c = HEADER_CHECKS.find((x) => x.id === check);
  if (!c) throw new Error(`no check ${check}`);
  return c.run(r).map((f) => f.verdict);
}

const STRONG_CSP = "default-src 'self'; script-src 'self'; frame-ancestors 'none'";

describe('each header check: a failing and a passing response', () => {
  it('csp', () => {
    expect(verdicts('csp', doc({}))).toEqual(['look']);
    expect(verdicts('csp', doc({ 'Content-Security-Policy': "script-src 'self' 'unsafe-inline' 'unsafe-eval' *" }))).toEqual(['look', 'look', 'look', 'look']);
    expect(verdicts('csp', doc({ 'content-security-policy': STRONG_CSP }))).toEqual(['fine']);
    expect(verdicts('csp', api({}))).toEqual([]);
  });

  it('hsts', () => {
    expect(verdicts('hsts', doc({}))).toEqual(['look']);
    expect(verdicts('hsts', doc({ 'Strict-Transport-Security': 'max-age=300' }))).toEqual(['look']);
    expect(verdicts('hsts', doc({ 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains' }))).toEqual(['fine']);
    expect(verdicts('hsts', doc({}, { url: 'http://shop.test/' }))).toEqual([]);
  });

  it('x-frame-options', () => {
    expect(verdicts('x-frame-options', doc({}))).toEqual(['look']);
    expect(verdicts('x-frame-options', doc({ 'X-Frame-Options': 'DENY' }))).toEqual(['fine']);
    expect(verdicts('x-frame-options', doc({ 'Content-Security-Policy': STRONG_CSP }))).toEqual(['fine']);
  });

  it('x-content-type-options', () => {
    expect(verdicts('x-content-type-options', api({}))).toEqual(['look']);
    expect(verdicts('x-content-type-options', api({ 'X-Content-Type-Options': 'nosniff' }))).toEqual(['fine']);
  });

  it('referrer-policy', () => {
    expect(verdicts('referrer-policy', doc({ 'Referrer-Policy': 'unsafe-url' }))).toEqual(['look']);
    expect(verdicts('referrer-policy', doc({}))).toEqual(['look']);
    expect(verdicts('referrer-policy', doc({ 'Referrer-Policy': 'strict-origin-when-cross-origin' }))).toEqual(['fine']);
  });

  it('permissions-policy', () => {
    expect(verdicts('permissions-policy', doc({}))).toEqual(['look']);
    expect(verdicts('permissions-policy', doc({ 'Permissions-Policy': 'camera=()' }))).toEqual(['fine']);
  });

  it('cookies: flags only, never the value', () => {
    const weak = HEADER_CHECKS.find((c) => c.id === 'cookies')!.run(doc({ 'Set-Cookie': 'sid=TOPSECRET; Path=/\ntheme=dark; SameSite=None' }));
    expect(weak.map((f) => f.verdict)).toEqual(['look', 'issue']);
    expect(JSON.stringify(weak)).not.toContain('TOPSECRET');
    expect(weak[0].seen).toContain('sid');
    expect(weak[0].seen).toMatch(/HttpOnly/);
    expect(verdicts('cookies', doc({ 'set-cookie': 'sid=x; HttpOnly; Secure; SameSite=Lax' }))).toEqual(['fine']);
    expect(verdicts('cookies', doc({}))).toEqual([]);
  });

  it('cors', () => {
    const reflected = api({ 'Access-Control-Allow-Origin': 'https://evil.test', 'Access-Control-Allow-Credentials': 'true' }, { requestHeaders: { Origin: 'https://evil.test' } });
    expect(verdicts('cors', reflected)).toEqual(['issue']);
    expect(verdicts('cors', api({ 'Access-Control-Allow-Origin': '*' }))).toEqual(['look']);
    expect(verdicts('cors', api({ 'Access-Control-Allow-Origin': 'https://shop.test' }, { requestHeaders: { Origin: 'https://shop.test' } }))).toEqual(['fine']);
    expect(verdicts('cors', api({}))).toEqual([]);
  });

  it('cache-credentialed', () => {
    const cred = { requestHeaders: { Cookie: 'sid=1' } };
    expect(verdicts('cache-credentialed', api({ 'Cache-Control': 'public, max-age=600' }, cred))).toEqual(['issue']);
    expect(verdicts('cache-credentialed', api({}, cred))).toEqual(['look']);
    expect(verdicts('cache-credentialed', api({ 'Cache-Control': 'private, no-store' }, cred))).toEqual(['fine']);
    expect(verdicts('cache-credentialed', api({ 'Cache-Control': 'public' }))).toEqual([]);
  });

  it('mixed-content', () => {
    expect(verdicts('mixed-content', api({}, { url: 'http://shop.test/api/me' }))).toEqual(['issue']);
    expect(verdicts('mixed-content', api({}, { url: 'http://cdn.test/a.png', resourceType: 'Image' }))).toEqual(['look']);
    expect(verdicts('mixed-content', api({}))).toEqual([]);
  });
});

describe('runHeaderChecks', () => {
  it('merges the same finding across responses and groups the text by verdict', () => {
    const findings = runHeaderChecks([api({}, { id: 'a1' }), api({}, { id: 'a2' }), doc({ 'X-Frame-Options': 'DENY' })]);
    const nosniff = findings.find((f) => f.check === 'x-content-type-options' && f.verdict === 'look')!;
    expect(nosniff.ids).toEqual(['a1', 'a2', 'd1']);
    const text = findingsText(findings, 3);
    expect(text).toMatch(/No request was sent/);
    expect(text.indexOf('Worth a look')).toBeLessThan(text.indexOf('Fine'));
    expect(text).toMatch(/verify/i);
    expect(text).toContain('[a1, a2, d1]');
  });
});
