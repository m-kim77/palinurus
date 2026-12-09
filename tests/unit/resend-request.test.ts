import { beforeEach, describe, expect, it } from 'vitest';
import { RESEND_RULE_ID, buildResendRule, draftFromEntry, headerLines, parseHeaderLines, planResend, resendUrlFilter, strayCredentials } from '../../src/lib/resend/request';
import { setLang } from '../../src/lib/i18n';

beforeEach(() => setLang('ko'));

const draft = (over: Partial<Parameters<typeof planResend>[0]> = {}) => ({ method: 'GET', url: 'https://api.shop.test/items?q=1', headers: '', body: '', ...over });

describe('parseHeaderLines', () => {
  it('reads one header per line and ignores blank lines', () => {
    expect(parseHeaderLines('Accept: application/json\n\nX-Test:  a: b \n')).toEqual({ headers: [{ name: 'Accept', value: 'application/json' }, { name: 'X-Test', value: 'a: b' }] });
  });

  it('says which line is not a header', () => {
    expect(parseHeaderLines('Accept application/json').error).toContain('Accept application/json');
    expect(parseHeaderLines('Bad Name: x').error).toContain('Bad Name');
  });

  it('writes headers back as lines', () => {
    expect(headerLines([{ name: 'A', value: '1' }, { name: 'B', value: '2' }])).toBe('A: 1\nB: 2');
  });
});

describe('draftFromEntry', () => {
  it('fills the editor from a recorded request, without the headers the browser writes itself', () => {
    const d = draftFromEntry({ method: 'POST', url: 'https://a.test/x', postData: '{"a":1}', requestHeaders: { ':authority': 'a.test', Host: 'a.test', 'Content-Length': '7', 'Content-Type': 'application/json', Cookie: 's=1' } });
    expect(d).toEqual({ method: 'POST', url: 'https://a.test/x', headers: 'Content-Type: application/json\nCookie: s=1', body: '{"a":1}' });
  });
});

describe('planResend', () => {
  it('splits the headers: the ones fetch refuses go through a rule, the rest with the request', () => {
    const r = planResend(draft({ headers: 'Cookie: s=1\nUser-Agent: Test/1\nReferer: https://shop.test/\nAuthorization: Bearer x\nX-Test: 1' }));
    if (!r.ok) throw new Error(r.error);
    expect(r.plan.ruleHeaders.map((h) => h.name)).toEqual(['Cookie', 'User-Agent', 'Referer']);
    expect(r.plan.fetchHeaders).toEqual([['Authorization', 'Bearer x'], ['X-Test', '1']]);
  });

  it('only sends to web addresses, with a known method', () => {
    expect(planResend(draft({ url: 'file:///etc/passwd' })).ok).toBe(false);
    expect(planResend(draft({ url: 'chrome://settings' })).ok).toBe(false);
    expect(planResend(draft({ url: 'not a url' })).ok).toBe(false);
    expect(planResend(draft({ method: 'CONNECT' })).ok).toBe(false);
    expect(planResend(draft({ method: 'delete' })).ok).toBe(true);
  });

  it('refuses a header that would smuggle a second one, and leaves out what the browser owns, saying so', () => {
    expect(planResend(draft({ headers: 'X-A: 1\rX-B: 2' })).ok).toBe(false);
    const r = planResend(draft({ headers: 'Host: evil.test\nContent-Length: 3\nX-A: 1' }));
    if (!r.ok) throw new Error(r.error);
    expect(r.plan.fetchHeaders).toEqual([['X-A', '1']]);
    expect(r.plan.ruleHeaders).toEqual([]);
    expect(r.plan.notes.join(' ')).toContain('Host');
  });

  it('sends no body with GET or HEAD, saying so', () => {
    const r = planResend(draft({ body: 'x=1' }));
    if (!r.ok) throw new Error(r.error);
    expect(r.plan.body).toBeUndefined();
    expect(r.plan.notes.join(' ')).toContain('GET');
    const post = planResend(draft({ method: 'POST', body: 'x=1' }));
    expect(post.ok && post.plan.body).toBe('x=1');
  });

  it('drops the fragment, which never goes to a server', () => {
    const r = planResend(draft({ url: 'https://a.test/x?y=1#frag' }));
    expect(r.ok && r.plan.url).toBe('https://a.test/x?y=1');
  });
});

describe('buildResendRule', () => {
  const plan = (headers: string, over: object = {}) => {
    const r = planResend(draft({ headers, ...over }));
    if (!r.ok) throw new Error(r.error);
    return r.plan;
  };

  it('needs no rule when fetch can send every header itself', () => {
    expect(buildResendRule(plan('X-A: 1'), 'ext')).toBeNull();
  });

  it('is tied to this one address and method, and to requests the extension makes', () => {
    const rule = buildResendRule(plan('Cookie: s=1', { method: 'POST' }), 'ext');
    expect(rule).toMatchObject({
      id: RESEND_RULE_ID,
      action: { type: 'modifyHeaders', requestHeaders: [{ header: 'Cookie', operation: 'set', value: 's=1' }] },
      condition: { urlFilter: '|https://api.shop.test/items?q=1|', isUrlFilterCaseSensitive: true, initiatorDomains: ['ext'], requestMethods: ['post'], resourceTypes: ['xmlhttprequest'] },
    });
  });

  it('keeps the filter anchored at both ends when the address holds filter characters', () => {
    expect(resendUrlFilter('https://a.test/x|y^z*')).toBe('|https://a.test/x*y*z*|');
  });
});

describe('strayCredentials', () => {
  const recorded = 'https://shop.test/api/cart';
  const d = (url: string, headers: string) => ({ method: 'GET', url, headers, body: '' });

  it('names the login headers that would go to another site than the one they were recorded on', () => {
    expect(strayCredentials(d('https://evil.test/collect', 'Cookie: s=1\nAuthorization: Bearer x\nX-Api-Key: k\nAccept: */*'), recorded)).toEqual(['Cookie', 'Authorization', 'X-Api-Key']);
    expect(strayCredentials(d('http://shop.test/api/cart', 'Cookie: s=1'), recorded)).toEqual(['Cookie']);
  });

  it('says nothing for the same site, for a request written from scratch, or without such headers', () => {
    expect(strayCredentials(d('https://shop.test/other?x=1', 'Cookie: s=1'), recorded)).toEqual([]);
    expect(strayCredentials(d('https://evil.test/', 'Cookie: s=1'), undefined)).toEqual([]);
    expect(strayCredentials(d('https://evil.test/', 'Accept: */*'), recorded)).toEqual([]);
    expect(strayCredentials(d('not a url', 'Cookie: s=1'), recorded)).toEqual([]);
  });
});
