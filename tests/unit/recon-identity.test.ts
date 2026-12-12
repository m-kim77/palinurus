import { describe, expect, it } from 'vitest';
import { accessText, classifyAccess, cookieHeaderFor, identityNameError, latestAuthorization, resolveAs, substituteIdentity, type AccessRow, type Identity } from '../../src/lib/recon/identity';

const B: Identity = {
  name: 'B',
  site: 'shop.test',
  capturedAt: Date.UTC(2026, 11, 12, 10),
  cookies: [
    { name: 'sid', value: 'bob-session', domain: 'shop.test', path: '/', secure: false },
    { name: 'api', value: 'bob-api', domain: '.shop.test', path: '/api', secure: false },
    { name: 'sec', value: 'only-https', domain: 'shop.test', path: '/', secure: true },
  ],
  authorization: 'Bearer bob-token',
  authorizationOrigin: 'https://shop.test',
};

const req = (over: object = {}) => ({ method: 'GET', url: 'http://shop.test/api/users/1', headers: { Cookie: 'sid=alice-session', authorization: 'Bearer alice-token', Accept: 'application/json' }, ...over });

describe('identity names', () => {
  it('accept a short name and refuse empty, reserved, too long or duplicate ones', () => {
    expect(identityNameError('B', [])).toBeUndefined();
    expect(identityNameError('  ', [])).toMatch(/name/);
    expect(identityNameError('anonymous', [])).toMatch(/reserved/);
    expect(identityNameError('x'.repeat(41), [])).toMatch(/40/);
    expect(identityNameError('b', [B])).toMatch(/already/);
  });

  it('resolve "as" to an identity of the site by name, case-insensitive, or to anonymous', () => {
    expect(resolveAs('anonymous', [B])).toBe('anonymous');
    expect(resolveAs('b', [B])).toBe(B);
    expect(resolveAs('C', [B])).toMatchObject({ error: expect.stringMatching(/No identity "C".*B.*Developer tools/s) });
    expect(resolveAs('C', [])).toMatchObject({ error: expect.stringMatching(/Save this tab's login as identity B/) });
  });
});

describe('cookies of an identity for an address', () => {
  it('sends only the cookies whose domain, path and Secure flag fit the address', () => {
    expect(cookieHeaderFor(B.cookies, 'http://shop.test/api/users/1')).toBe('sid=bob-session; api=bob-api');
    expect(cookieHeaderFor(B.cookies, 'https://www.shop.test/api/x')).toBe('api=bob-api');
    expect(cookieHeaderFor(B.cookies, 'https://shop.test/apix')).toBe('sid=bob-session; sec=only-https');
  });
});

describe('identity substitution', () => {
  it("replaces the recorded cookie and authorization by the identity's, keeping everything else", () => {
    const r = substituteIdentity(req({ url: 'https://shop.test/api/users/1' }), B);
    expect(r).toMatchObject({ ok: true });
    if (!r.ok) return;
    expect(r.request.headers).toEqual({ Accept: 'application/json', Cookie: 'sid=bob-session; api=bob-api; sec=only-https', Authorization: 'Bearer bob-token' });
    expect(r.request.url).toBe('https://shop.test/api/users/1');
    expect(r.secrets).toEqual(expect.arrayContaining(['bob-session', 'bob-api', 'Bearer bob-token']));
  });

  it('sends nothing of a login as anonymous', () => {
    const r = substituteIdentity(req(), 'anonymous');
    expect(r.ok && r.request.headers).toEqual({ Accept: 'application/json' });
  });

  it('refuses another registrable site, even a lookalike', () => {
    expect(substituteIdentity(req({ url: 'http://shop.test.evil.test/api' }), B)).toMatchObject({ ok: false, error: expect.stringMatching(/captured on shop\.test/) });
    expect(substituteIdentity(req({ url: 'http://api.shop.test/x' }), B)).toMatchObject({ ok: true });
  });

  it('does not invent an Authorization header the identity does not have', () => {
    const r = substituteIdentity(req(), { ...B, authorization: undefined });
    expect(r.ok && Object.keys(r.request.headers)).toEqual(['Accept', 'Cookie']);
  });
});

describe('identity substitution of other credentials', () => {
  const withKeys = (url = 'https://shop.test/api/users/1') =>
    req({ url, headers: { Cookie: 'sid=alice-session', 'X-Auth-Token': 'alice-x', 'X-CSRF-Token': 'alice-csrf', 'Proxy-Authorization': 'Basic a', Accept: 'application/json' } });

  it("drops the recorded account's other credential headers too, and names them", () => {
    for (const who of ['anonymous' as const, B]) {
      const r = substituteIdentity(withKeys(), who);
      expect(r.ok).toBe(true);
      if (!r.ok) continue;
      expect(Object.keys(r.request.headers).map((k) => k.toLowerCase())).not.toEqual(expect.arrayContaining(['x-auth-token']));
      expect(JSON.stringify(r.request.headers)).not.toMatch(/alice/);
      expect(r.removed).toEqual(expect.arrayContaining(['X-Auth-Token', 'X-CSRF-Token', 'Proxy-Authorization']));
    }
  });

  it('keeps short cookie values out of the values to hide, so ordinary text is not blanked', () => {
    const r = substituteIdentity(req(), { ...B, cookies: [...B.cookies, { name: 'theme', value: '1', domain: 'shop.test', path: '/', secure: false }] });
    expect(r.ok && r.secrets).not.toContain('1');
    expect(r.ok && r.secrets.some((v) => v.includes('theme=1'))).toBe(true);
  });

  it('does not send an Authorization captured over https to a plain http address', () => {
    const secure = { ...B, authorizationOrigin: 'https://shop.test' };
    const plain = substituteIdentity(req(), secure);
    expect(plain.ok && plain.request.headers.Authorization).toBeUndefined();
    const tls = substituteIdentity(req({ url: 'https://shop.test/api/users/1' }), secure);
    expect(tls.ok && tls.request.headers.Authorization).toBe('Bearer bob-token');
  });
});

describe('the latest credentialed request', () => {
  it('is the newest request of the site that carried an Authorization header', () => {
    const entries: { url: string; startedAt: number; requestHeaders: Record<string, string> }[] = [
      { url: 'http://shop.test/a', startedAt: 1, requestHeaders: { Authorization: 'Bearer old' } },
      { url: 'http://shop.test/b', startedAt: 3, requestHeaders: { authorization: 'Bearer new' } },
      { url: 'http://other.test/c', startedAt: 5, requestHeaders: { Authorization: 'Bearer other' } },
      { url: 'http://shop.test/d', startedAt: 4, requestHeaders: {} },
    ];
    expect(latestAuthorization(entries, 'shop.test')).toBe('Bearer new');
    expect(latestAuthorization([], 'shop.test')).toBeUndefined();
  });

  it('skips requests Palinurus resent, which may carry another identity', () => {
    const entries = [
      { url: 'http://shop.test/a', startedAt: 1, requestHeaders: { Authorization: 'Bearer page' } },
      { url: 'http://shop.test/b', startedAt: 5, requestHeaders: { Authorization: 'Bearer worn-b' }, resentFrom: '7:a', asIdentity: 'B' },
      { url: 'http://shop.test/c', startedAt: 6, requestHeaders: { Authorization: 'Bearer resent' }, resentFrom: '7:a' },
    ];
    expect(latestAuthorization(entries, 'shop.test')).toBe('Bearer page');
  });
});

describe('access verdicts', () => {
  const ok = { status: 200, body: '{"id":1,"name":"Alice"}' };

  it('same data, different data, denied, redirected to login, error', () => {
    expect(classifyAccess(ok, { status: 200, body: '{"name":"Alice","id":1}' })).toBe('same data came back');
    expect(classifyAccess(ok, { status: 200, body: '{"id":2,"name":"Bob"}' })).toBe('different');
    expect(classifyAccess(ok, { status: 401, body: '{"error":"login"}' })).toBe('denied');
    expect(classifyAccess(ok, { status: 403, body: '' })).toBe('denied');
    expect(classifyAccess(ok, { status: 302, body: '', location: '/login?next=/api' })).toBe('redirected to login');
    expect(classifyAccess(ok, { status: 302, body: '', location: '/elsewhere' })).toBe('different');
    expect(classifyAccess(ok, { error: 'Failed to fetch' })).toBe('error');
  });

  it('a page that answers 200 with a login form is a login redirect too', () => {
    expect(classifyAccess({ status: 200, body: '<h1>Orders</h1>' }, { status: 200, body: '<form action="/login"><input type="password" name="password"></form>' })).toBe('redirected to login');
  });

  it('writes a table with the key diff of the first differing rows and the skipped ones', () => {
    const rows: AccessRow[] = [
      { id: '12', method: 'GET', url: 'http://shop.test/api/users/1', before: { status: 200, length: 23 }, after: { status: 200, length: 21 }, verdict: 'different', keyDiff: 'changed: id, name' },
      { id: '13', method: 'GET', url: 'http://shop.test/api/me', before: { status: 200, length: 10 }, after: { status: 401, length: 17 }, verdict: 'denied' },
      { id: '14', method: 'POST', url: 'http://shop.test/api/notes', skipped: 'not GET or HEAD' },
    ];
    const text = accessText(rows, 'B');
    expect(text).toMatch(/as B/);
    expect(text).toMatch(/\[12\] GET http:\/\/shop\.test\/api\/users\/1 \| 200, 23 B \| 200, 21 B \| different/);
    expect(text).toMatch(/changed: id, name/);
    expect(text).toMatch(/\[14\].*skipped.*resend_request with as/);
  });
});

describe('D2: an Authorization keeps the origin it was captured from', () => {
  const auth = (origin: string): Identity => ({ ...B, cookies: [], authorization: 'Bearer bob-token', authorizationOrigin: origin });
  const authOf = (url: string, who: Identity) => {
    const r = substituteIdentity(req({ url }), who);
    return r.ok ? r.request.headers.Authorization : 'refused';
  };

  it('goes only to https on the site when captured over https', () => {
    const who = auth('https://api.shop.test');
    expect(authOf('https://api.shop.test/x', who)).toBe('Bearer bob-token');
    expect(authOf('https://www.shop.test/x', who)).toBe('Bearer bob-token');
    expect(authOf('http://api.shop.test/x', who)).toBeUndefined();
    expect(authOf('http://shop.test/x', who)).toBeUndefined();
  });

  it('captured over plain http on a public host, still goes only to https', () => {
    const who = auth('http://shop.test');
    expect(authOf('http://shop.test/x', who)).toBeUndefined();
    expect(authOf('https://shop.test/x', who)).toBe('Bearer bob-token');
  });

  it('captured over http on a localhost-style host, goes to that host over http', () => {
    const local: Identity = { ...auth('http://localhost:3000'), site: 'localhost' };
    expect(authOf('http://localhost:3000/x', local)).toBe('Bearer bob-token');
    const loop: Identity = { ...auth('http://127.0.0.1:8080'), site: '127.0.0.1' };
    expect(authOf('http://127.0.0.1:8080/x', loop)).toBe('Bearer bob-token');
  });

  it('without a known origin (stored before this change), is sent nowhere', () => {
    expect(authOf('https://shop.test/x', { ...B, cookies: [], authorizationOrigin: undefined })).toBeUndefined();
  });
});
