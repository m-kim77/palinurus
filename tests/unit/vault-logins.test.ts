import { describe, expect, it } from 'vitest';
import { groupLogins, loginEntries, loginError, loginKeyBase, type SavedLogin } from '../../src/lib/vault/logins';
import type { VaultEntry } from '../../src/lib/vault/store';

const SITE = 'https://nid.naver.com';
const login = (over: Partial<SavedLogin> = {}): SavedLogin => ({ base: 'naver', name: '네이버', id: 'gildong', password: 'pw-12345', origins: [SITE], ...over });

describe('loginKeyBase', () => {
  it.each([
    ['https://www.naver.com', 'naver'],
    ['https://nid.naver.com', 'naver'],
    ['https://www.gov.kr', 'gov'],
    ['https://www.hometax.go.kr', 'hometax'],
    ['https://shop.example.co.uk', 'example'],
    // Suffixes a short hand-made list misses: the Public Suffix List knows them.
    ['https://www.example.seoul.kr', 'example'],
    ['https://minwon.busan.kr', 'minwon'],
    ['https://shop.example.com.au', 'example'],
    ['https://alice.github.io', 'alice'],
    ['http://localhost:3000', 'localhost'],
    ['https://192.168.0.10', '192-168-0-10'],
  ])('names the keys of %s after the site: %s', (origin, base) => {
    expect(loginKeyBase(origin, [])).toBe(base);
  });

  it('numbers a second login on the same site', () => {
    expect(loginKeyBase(SITE, ['naver_id', 'naver_pw'])).toBe('naver2');
    expect(loginKeyBase(SITE, ['naver_id', 'naver2_pw'])).toBe('naver3');
  });
});

describe('loginEntries and groupLogins', () => {
  it('stores a login as a visible id entry and a hidden password entry on the same sites', () => {
    const [id, pw] = loginEntries(login());

    expect(id).toEqual({ key: 'naver_id', label: '네이버 아이디', value: 'gildong', kind: 'snippet', origins: [SITE] });
    expect(pw).toEqual({ key: 'naver_pw', label: '네이버 비밀번호', value: 'pw-12345', kind: 'secret', origins: [SITE] });
  });

  it('reads the pair back as one login and leaves other entries as single values', () => {
    const single: VaultEntry = { key: 'card_memo', label: 'memo', value: 'x', kind: 'snippet', origins: [SITE] };

    const grouped = groupLogins([...loginEntries(login()), single]);

    expect(grouped.logins).toEqual([login()]);
    expect(grouped.singles).toEqual([single]);
  });

  it('does not pair an id with no password, or a password that is not hidden', () => {
    const [id, pw] = loginEntries(login());

    expect(groupLogins([id]).logins).toEqual([]);
    expect(groupLogins([id, { ...pw, kind: 'snippet' }]).logins).toEqual([]);
    expect(groupLogins([id, { ...pw, kind: 'snippet' }]).singles).toHaveLength(2);
  });
});

describe('loginError', () => {
  it('accepts a complete login', () => {
    expect(loginError(login())).toBeUndefined();
  });

  it.each([
    ['name', { name: ' ' }],
    ['id', { id: '' }],
    ['password', { password: 'ab' }],
    ['origins', { origins: [] }],
    ['insecure', { origins: ['http://example.com'] }],
    // The name is shown to the AI: it must not give the id away.
    ['name-shows-id', { name: 'gildong 계정' }],
  ])('reports %s', (code, over) => {
    expect(loginError(login(over as Partial<SavedLogin>))).toBe(code);
  });
});
