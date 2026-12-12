import { describe, expect, it } from 'vitest';
import { cut, find, policyFor, shown, type MaskContext } from '../../src/lib/mask';

const CANARY = 'cnryQ7wX2vB9kLm4';
const ctx = (over: Partial<MaskContext> = {}): MaskContext => ({ rawSites: [], ...over });

describe('policyFor', () => {
  it('is raw only for the address the data came from, matched by host or subdomain of the entry', () => {
    const c = ctx({ rawSites: ['shop.test'] });
    expect(policyFor('https://shop.test/a', c).raw).toBe(true);
    expect(policyFor('https://api.shop.test/a', c).raw).toBe(true);
    expect(policyFor('https://evilshop.test/a', c).raw).toBe(false);
    expect(policyFor('https://other.test/?u=shop.test', c).raw).toBe(false);
  });

  it('never matches a public suffix or a multi-tenant host entry, even when given one directly', () => {
    expect(policyFor('https://alice.github.io/', ctx({ rawSites: ['github.io'] })).raw).toBe(false);
    expect(policyFor('https://x.co.uk/', ctx({ rawSites: ['co.uk'] })).raw).toBe(false);
    expect(policyFor('https://b.s3.amazonaws.com/', ctx({ rawSites: ['amazonaws.com'] })).raw).toBe(false);
  });

  it('is not raw for data sent as an identity, or when another source address is not raw', () => {
    const c = ctx({ rawSites: ['shop.test'] });
    expect(policyFor('https://shop.test/a', c, { asIdentity: true }).raw).toBe(false);
    expect(policyFor('https://shop.test/a', c, { alsoFrom: ['https://other.test/'] }).raw).toBe(false);
    expect(policyFor('https://shop.test/a', c, { alsoFrom: ['https://www.shop.test/'] }).raw).toBe(true);
  });

  it('is not raw for addresses that are not http(s)', () => {
    expect(policyFor('data:text/plain,token=1', ctx({ rawSites: ['shop.test'] })).raw).toBe(false);
    expect(policyFor(undefined, ctx({ rawSites: ['shop.test'] })).raw).toBe(false);
  });

  it('keeps the port when the entry names one', () => {
    const c = ctx({ rawSites: ['localhost:3000'] });
    expect(policyFor('http://localhost:3000/', c).raw).toBe(true);
    expect(policyFor('http://localhost:4000/', c).raw).toBe(false);
  });
});

describe('shown', () => {
  const masked = policyFor('https://shop.test/', ctx());
  const raw = policyFor('https://shop.test/', ctx({ rawSites: ['shop.test'] }));
  const typed = (s: string) => s.split('typedsecret').join('(hidden)');

  it('hides secrets in every kind when not raw', () => {
    expect(shown('url', `https://shop.test/?access_token=${CANARY}`, masked)).not.toContain(CANARY);
    expect(shown('url', `https://shop.test/?sig=${CANARY}`, masked)).not.toContain(CANARY);
    expect(shown('header', `session=${CANARY}`, masked, { name: 'Cookie' })).not.toContain(CANARY);
    expect(shown('header', CANARY, masked, { name: 'x-amz-security-token' })).not.toContain(CANARY);
    expect(shown('header', `https://shop.test/?token=${CANARY}`, masked, { name: 'Referer' })).not.toContain(CANARY);
    expect(shown('body', `{"password":"${CANARY}"}`, masked)).not.toContain(CANARY);
    expect(shown('text', `failed with Bearer ${CANARY}`, masked)).not.toContain(CANARY);
    expect(shown('text', `see https://shop.test/?token=${CANARY}`, masked)).not.toContain(CANARY);
    expect(shown('storage-value', `{"refresh_token":"${CANARY}"}`, masked)).not.toContain(CANARY);
  });

  it('shows values on a raw site but still applies the typed-secret mask', () => {
    const p = policyFor('https://shop.test/', ctx({ rawSites: ['shop.test'], mask: typed }));
    expect(shown('body', `{"password":"${CANARY}"}`, raw)).toContain(CANARY);
    expect(shown('body', `{"password":"typedsecret"}`, p)).not.toContain('typedsecret');
    expect(shown('url', 'https://shop.test/?q=typedsecret', p)).not.toContain('typedsecret');
  });

  it('hides credential fields inside nested and escaped JSON and form bodies', () => {
    expect(shown('body', JSON.stringify({ data: JSON.stringify({ token: CANARY }) }), masked)).not.toContain(CANARY);
    expect(shown('body', `prefix {\\"apiKey\\":\\"${CANARY}\\"} suffix`, masked)).not.toContain(CANARY);
    expect(shown('body', `user=a&_csrf=${CANARY}&x=1`, masked)).not.toContain(CANARY);
    expect(shown('body', `user=a b&password=${CANARY}`, masked)).not.toContain(CANARY);
  });

  it('hides credentials inside a base64 text body', () => {
    const b64 = btoa(JSON.stringify({ session_id: CANARY, ok: true }));
    expect(shown('body', b64, masked)).not.toContain(CANARY);
    expect(shown('body', b64, masked)).not.toContain(b64.slice(0, 20));
  });

  it('hides values that a body carried under a secret name wherever they show up again', () => {
    const out = shown('body', `{"token":"${CANARY}","echo":"you sent ${CANARY}"}`, masked);
    expect(out).not.toContain(CANARY);
  });

  it('treats a token-shaped run touching the end of text truncated at capture as secret', () => {
    expect(shown('body', `{"ok":1,"token":"${CANARY.slice(0, 10)}`, masked, { truncated: true })).not.toContain(CANARY.slice(0, 7));
    expect(shown('text', `prefix ${CANARY.slice(0, 12)}`, masked, { truncated: true })).not.toContain(CANARY.slice(0, 7));
  });
});

describe('find and cut', () => {
  const masked = policyFor('https://shop.test/', ctx());

  it('cannot confirm a hidden value by a search that is a prefix of it', () => {
    const text = shown('body', `{"token":"${CANARY}"}`, masked);
    expect(find(text, CANARY.slice(0, 8))).toBe(false);
    expect(find(text, 'TOKEN')).toBe(true);
  });

  it('cuts the masked text, never exposing part of a hidden value', () => {
    const text = shown('body', `{"token":"${CANARY}"}`, masked);
    const out = cut(text, 14);
    expect(out).not.toContain(CANARY.slice(0, 4));
    expect(out.startsWith(text.slice(0, 14))).toBe(true);
    expect(cut(text, 1000)).toBe(text);
  });

  it('uses the given note for what was cut', () => {
    const text = shown('text', 'a'.repeat(30), masked);
    expect(cut(text, 10, (n, max) => ` [${n}/${max}]`)).toBe(`${'a'.repeat(10)} [30/10]`);
  });
});
