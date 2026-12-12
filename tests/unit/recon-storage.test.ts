import { describe, expect, it } from 'vitest';
import { describeShape, jwtSummary } from '../../src/lib/recon/value-shape';
import { readStorageArgs, shownValue, storageObservations, storageText, type CookieInfo, type StorageItem } from '../../src/lib/recon/storage';

const b64url = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const NOW = Date.UTC(2026, 11, 12);
const EXP = Date.UTC(2027, 0, 1) / 1000;
const IAT = Date.UTC(2026, 11, 1) / 1000;
const JWT = `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ sub: 'user-4242', email: 'a@b.test', exp: EXP, iat: IAT })}.c2lnbmF0dXJlLXNlY3JldC12YWx1ZQ`;

const cookie = (over: Partial<CookieInfo>): CookieInfo => ({ name: 'pref', value: 'dark', domain: 'shop.test', path: '/', expires: -1, size: 8, httpOnly: false, secure: false, ...over });
const item = (over: Partial<StorageItem>): StorageItem => ({ origin: 'https://shop.test', area: 'local', key: 'theme', value: 'dark', ...over });

describe('value shapes', () => {
  it('name what a value looks like without showing it', () => {
    expect(describeShape(JWT)).toBe('JWT');
    expect(describeShape('a'.repeat(8) + '0123456789abcdef'.repeat(2))).toBe('hex of 40 chars');
    expect(describeShape('QmFzZTY0IGVuY29kZWQgdmFsdWUgaGVyZSE+Pz8/')).toBe('base64 of 40 chars');
    expect(describeShape('{"a":1,"b":{"x":2},"c":[3]}')).toBe('JSON with keys a, b, c');
    expect(describeShape('[1,2,3]')).toBe('JSON list of 3');
    expect(describeShape('12345')).toBe('number');
    expect(describeShape('hello world')).toBe('text of 11 chars');
    expect(describeShape('')).toBe('empty');
  });

  it('do not call an ordinary word or a short id base64 or hex', () => {
    expect(describeShape('dashboard')).toBe('text of 9 chars');
    expect(describeShape('deadbeef')).toBe('text of 8 chars');
  });

  it('summarise a JWT by its header, claim names and dates, never its signature or claim values', () => {
    const s = jwtSummary(JWT)!;
    expect(s).toContain('"alg":"HS256"');
    expect(s).toMatch(/claims: sub, email, exp, iat/);
    expect(s).toContain('exp 2027-01-01T00:00:00.000Z');
    expect(s).toContain('iat 2026-12-01T00:00:00.000Z');
    expect(s).not.toContain('user-4242');
    expect(s).not.toContain('a@b.test');
    expect(s).not.toContain('c2lnbmF0dXJl');
  });

  it('give no summary for something that is not a JWT', () => {
    expect(jwtSummary('abc.def.ghi')).toBeUndefined();
    expect(jwtSummary('plain')).toBeUndefined();
  });
});

describe('shown values', () => {
  const opts = { raw: false, maxChars: 200 };

  it('hide every cookie value, saying what it looks like', () => {
    const v = shownValue({ name: 'pref', value: 'dark', cookie: true }, opts);
    expect(v).not.toContain('dark');
    expect(v).toMatch(/hidden.*text of 4 chars/);
  });

  it('hide a credential-named storage key and summarise a JWT in it', () => {
    const v = shownValue({ name: 'authToken', value: JWT, cookie: false }, opts);
    expect(v).toMatch(/hidden: JWT/);
    expect(v).toContain('claims: sub, email, exp, iat');
    expect(v).not.toContain('user-4242');
  });

  it('hide token shapes and credential fields inside an ordinary value', () => {
    const v = shownValue({ name: 'state', value: JSON.stringify({ user: 'alice', accessToken: 'zzzzzzzzzzzz', key: 'sk-abcdefghijklmnopqrstu' }), cookie: false }, opts);
    expect(v).toContain('alice');
    expect(v).not.toContain('zzzzzzzzzzzz');
    expect(v).not.toContain('sk-abcdefghijklmnopqrstu');
  });

  it('hide an unnamed JWT kept in storage', () => {
    const v = shownValue({ name: 'blob', value: JWT, cookie: false }, opts);
    expect(v).not.toContain(JWT.split('.')[1]);
  });

  it('show an ordinary value, cut at max_value_chars', () => {
    expect(shownValue({ name: 'theme', value: 'dark', cookie: false }, opts)).toBe('dark');
    expect(shownValue({ name: 'theme', value: 'x'.repeat(500), cookie: false }, { raw: false, maxChars: 200 })).toMatch(/^x{200}… \(500 chars\)$/);
  });

  it('show everything as it is for a site the user opened up', () => {
    expect(shownValue({ name: 'sid', value: 'abc123', cookie: true }, { raw: true, maxChars: 200 })).toBe('abc123');
    expect(shownValue({ name: 'authToken', value: JWT, cookie: false }, { raw: true, maxChars: 4000 })).toBe(JWT);
  });
});

describe('storage arguments', () => {
  it('default and clamp', () => {
    expect(readStorageArgs({})).toEqual({ kind: 'all', filter: '', maxValueChars: 200, offset: 0, limit: 50 });
    expect(readStorageArgs({ kind: 'COOKIES', max_value_chars: 99_999, limit: 1000, offset: -3, filter: ' Tok ' })).toEqual({ kind: 'cookies', filter: 'tok', maxValueChars: 4000, offset: 0, limit: 200 });
    expect(readStorageArgs({ kind: 'nonsense', max_value_chars: 1 })).toMatchObject({ kind: 'all', maxValueChars: 20 });
  });
});

describe('storage observations', () => {
  const at = { now: NOW, https: true };

  it('point at a session-looking cookie readable by scripts or sent over plain http', () => {
    const notes = storageObservations([cookie({ name: 'sessionid', value: 'x' })], [], at);
    expect(notes.join('\n')).toMatch(/sessionid.*HttpOnly/);
    expect(notes.join('\n')).toMatch(/sessionid.*Secure/);
    expect(notes.every((n) => /verify|check/i.test(n))).toBe(true);
  });

  it('point at SameSite=None and a very long expiry', () => {
    const notes = storageObservations([cookie({ name: 'auth', httpOnly: true, secure: true, sameSite: 'None', expires: NOW / 1000 + 365 * 86400 })], [], at).join('\n');
    expect(notes).toMatch(/auth.*SameSite=None/);
    expect(notes).toMatch(/auth.*expires/);
  });

  it('point at a token kept in localStorage, by name or by shape', () => {
    expect(storageObservations([], [item({ key: 'access_token', value: 'abcdefabcdef' })], at).join('\n')).toMatch(/access_token.*localStorage/);
    expect(storageObservations([], [item({ key: 'blob', value: JWT })], at).join('\n')).toMatch(/blob.*localStorage/);
  });

  it('say nothing about a harmless preference cookie and plain storage', () => {
    expect(storageObservations([cookie({})], [item({})], at)).toEqual([]);
  });

  it('does not ask for Secure on a plain-http site', () => {
    expect(storageObservations([cookie({ name: 'sid', httpOnly: true })], [], { now: NOW, https: false }).join('\n')).not.toMatch(/Secure/);
  });
});

describe('storage text', () => {
  const input = {
    cookies: [cookie({ name: 'sid', value: 'secret-session', httpOnly: true, secure: true, sameSite: 'Lax' as const, expires: EXP }), cookie({ name: 'pref', partitioned: true })],
    items: [item({ key: 'theme' }), item({ key: 'token', value: JWT }), item({ origin: 'https://widget.other.test', area: 'session', key: 'w', value: '1' })],
    notes: ['Storage of https://ads.blocked.test was left out: the site limit does not allow it.'],
  };
  const opts = { rawFor: () => false, now: NOW, https: true };

  it('lists cookies with their flags, then storage per origin, values hidden as needed', () => {
    const text = storageText(input, readStorageArgs({}), opts);
    expect(text).toMatch(/sid · shop\.test \/ · expires 2027-01-01.* · \d+ B · HttpOnly Secure SameSite=Lax/);
    expect(text).toMatch(/pref .*partitioned/);
    expect(text).not.toContain('secret-session');
    expect(text).toMatch(/localStorage of https:\/\/shop\.test/);
    expect(text).toMatch(/sessionStorage of https:\/\/widget\.other\.test/);
    expect(text).toContain('theme');
    expect(text).toContain('left out: the site limit');
    expect(text).toMatch(/To verify/);
  });

  it('filters by kind and name and pages through the rows', () => {
    expect(storageText(input, readStorageArgs({ kind: 'cookies' }), opts)).not.toContain('localStorage');
    expect(storageText(input, readStorageArgs({ kind: 'local', filter: 'tok' }), opts)).not.toContain('theme');
    const page = storageText(input, readStorageArgs({ limit: 2 }), opts);
    expect(page).toMatch(/1-2 of 5/);
    expect(page).toMatch(/offset=2/);
  });

  it('says so when nothing matches', () => {
    expect(storageText(input, readStorageArgs({ filter: 'zzz' }), opts)).toMatch(/No cookies or storage entries match/);
  });

  it('shows values unmasked for a site the user opened up', () => {
    expect(storageText(input, readStorageArgs({}), { ...opts, rawFor: () => true })).toContain('secret-session');
  });
});
