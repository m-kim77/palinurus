import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { NetEntry } from '../../src/lib/browser/network';

type Mod = typeof import('../../src/lib/recon/har');
let m: Mod;

beforeAll(async () => {
  vi.stubGlobal('chrome', { debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } }, tabs: { onCreated: { addListener: () => {} } } });
  m = await import('../../src/lib/recon/har');
});

const entry = (over: Partial<NetEntry> = {}): NetEntry => ({
  key: 'r1',
  requestId: 'r1',
  tabId: 1,
  method: 'POST',
  url: 'https://shop.test/api/login?token=QSECRET&x=1',
  resourceType: 'Fetch',
  startedAt: Date.UTC(2026, 0, 1),
  endedAt: Date.UTC(2026, 0, 1) + 120,
  requestHeaders: { Cookie: 'sid=COOKIESECRET', Authorization: 'Bearer AUTHSECRET', 'Content-Type': 'application/json' },
  postData: '{"user":"kim","password":"PWSECRET"}',
  status: 200,
  statusText: 'OK',
  responseHeaders: { 'Set-Cookie': 'sid=NEWSECRET; HttpOnly', 'Content-Type': 'application/json' },
  mimeType: 'application/json',
  responseBody: '{"ok":true}',
  encodedSize: 11,
  ...over,
});

describe('buildHar', () => {
  it('is HAR 1.2 with every required field', () => {
    const har = m.buildHar([entry()], { rawSites: [] });
    expect(har.log.version).toBe('1.2');
    expect(har.log.creator.name).toBe('Palinurus');
    const e = har.log.entries[0];
    expect(e.startedDateTime).toBe('2026-01-01T00:00:00.000Z');
    expect(e.time).toBe(120);
    expect(e.request).toMatchObject({ method: 'POST', httpVersion: expect.any(String), headersSize: -1, cookies: [] });
    expect(e.request.queryString).toEqual([
      { name: 'token', value: '(redacted)' },
      { name: 'x', value: '1' },
    ]);
    expect(e.request.postData!.mimeType).toBe('application/json');
    expect(e.response).toMatchObject({ status: 200, statusText: 'OK', redirectURL: '', headersSize: -1, bodySize: 11 });
    expect(e.response.content).toMatchObject({ size: 11, mimeType: 'application/json', text: '{"ok":true}' });
    expect(e.cache).toEqual({});
    expect(e.timings).toMatchObject({ send: expect.any(Number), wait: expect.any(Number), receive: expect.any(Number) });
  });

  it('masks credential values and says so in a comment', () => {
    const har = m.buildHar([entry()], { rawSites: [] });
    const text = JSON.stringify(har);
    for (const secret of ['COOKIESECRET', 'AUTHSECRET', 'PWSECRET', 'NEWSECRET', 'QSECRET']) expect(text).not.toContain(secret);
    expect(har.log.comment).toMatch(/masked/i);
    expect(har.log.entries[0].comment).toMatch(/masked/i);
  });

  it('keeps values for a site in rawRequestSites and says which', () => {
    const har = m.buildHar([entry(), entry({ key: 'r2', url: 'https://other.test/a' })], { rawSites: ['shop.test'] });
    expect(JSON.stringify(har.log.entries[0])).toContain('COOKIESECRET');
    expect(JSON.stringify(har.log.entries[1])).not.toContain('COOKIESECRET');
    expect(har.log.comment).toMatch(/shop\.test/);
  });

  it('masks a resend that wore a saved identity even on a site the user opened up', () => {
    const har = m.buildHar([entry({ asIdentity: 'B', resentFrom: 'r0' })], { rawSites: ['shop.test'] });
    expect(JSON.stringify(har)).not.toContain('COOKIESECRET');
  });

  it('keeps everything when masking is switched off', () => {
    const har = m.buildHar([entry()], { rawSites: [], mask: false });
    expect(JSON.stringify(har)).toContain('COOKIESECRET');
    expect(har.log.comment).toMatch(/not masked/i);
  });

  it('marks a body that was cut when recorded, and base64 bodies', () => {
    const cut = m.buildHar([entry({ responseBody: 'x'.repeat(10), bodyTruncated: true }), entry({ key: 'b', responseBody: 'AAAA', responseBodyBase64: true })], { rawSites: [] });
    expect(cut.log.entries[0].response.content.comment).toMatch(/truncated/i);
    expect(cut.log.entries[1].response.content.encoding).toBe('base64');
  });

  it('marks a resent request with what it came from and its note', () => {
    const har = m.buildHar([entry({ key: 'r3', resentFrom: 'r1', resendNote: 'id 2' })], { rawSites: [] });
    expect(har.log.entries[0]._palinurusResentFrom).toBe('r1');
    expect(har.log.entries[0]._palinurusNote).toBe('id 2');
  });
});

describe('HAR masking goes through the one path', () => {
  const CANARY = 'cnryP0oI9uY8tR7e';
  const json = (har: unknown) => JSON.stringify(har);

  it('masks a resend record whose source request was not on a raw site', () => {
    const rec = entry({ url: `https://www.shop.test/x?token=${CANARY}`, resentFrom: 'a', resentFromUrl: 'https://other.test/x' });
    expect(json(m.buildHar([rec], { rawSites: ['shop.test'] }))).not.toContain(CANARY);
  });

  it('does not name an identity-sent request\'s site as kept in the log comment', () => {
    const har = m.buildHar([entry({ asIdentity: 'B', identityRef: { name: 'B', site: 'shop.test', capturedAt: 1 } })], { rawSites: ['shop.test'] });
    expect(har.log.comment).not.toContain('kept as recorded');
  });

  it('masks credentials in non-JSON, nested JSON and base64 bodies', () => {
    const bodies = [`<script>var apiKey = "${CANARY}"</script>`, JSON.stringify({ d: JSON.stringify({ secret: CANARY }) }), btoa(JSON.stringify({ password: CANARY }))];
    for (const responseBody of bodies) expect(json(m.buildHar([entry({ mimeType: 'text/plain', responseBody })], { rawSites: [] }))).not.toContain(CANARY);
  });

  it('masks the end of a body cut at capture', () => {
    const har = m.buildHar([entry({ responseBody: `{"ok":1,"access_token":"${CANARY.slice(0, 12)}`, bodyTruncated: true })], { rawSites: [] });
    expect(json(har)).not.toContain(CANARY.slice(0, 7));
  });
});
