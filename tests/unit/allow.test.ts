import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  allowingConfirm,
  canAllowBeyondOnce,
  hostOfUrl,
  newSessionAllowance,
  siteAllowed,
  siteKey,
  withSite,
  withoutSite,
  type AllowDeps,
  type ConfirmChoice,
} from '../../src/lib/agent/allow';

function makeDeps(sites: string[] = []): AllowDeps & { saved: string[] } {
  const saved: string[] = [];
  return { saved, loadSites: async () => sites, saveSite: async (h) => void saved.push(h) };
}

describe('pure helpers', () => {
  it('allows beyond once only for clicks', () => {
    expect(canAllowBeyondOnce('click')).toBe(true);
    expect(canAllowBeyondOnce('upload')).toBe(false);
    expect(canAllowBeyondOnce('eval')).toBe(false);
  });

  it('normalizes site keys', () => {
    expect(siteKey('  WWW.Shop.com ')).toBe('shop.com');
    expect(siteKey(undefined)).toBe('');
    expect(siteKey('')).toBe('');
    expect(siteKey('wwwx.com')).toBe('wwwx.com');
  });

  it('extracts the host of http(s) urls only', () => {
    expect(hostOfUrl('https://www.a.com:8080/x?y=1')).toBe('www.a.com:8080');
    expect(hostOfUrl('http://a.com')).toBe('a.com');
    expect(hostOfUrl('chrome://settings')).toBeUndefined();
    expect(hostOfUrl('not a url')).toBeUndefined();
    expect(hostOfUrl('')).toBeUndefined();
    expect(hostOfUrl(undefined)).toBeUndefined();
  });

  it('matches a host against allowed sites including subdomains', () => {
    expect(siteAllowed('shop.a.com', ['a.com'])).toBe(true);
    expect(siteAllowed('www.a.com', ['A.com'])).toBe(true);
    expect(siteAllowed('a.com', ['a.com'])).toBe(true);
    expect(siteAllowed('nota.com', ['a.com'])).toBe(false);
    expect(siteAllowed('a.com.evil.io', ['a.com'])).toBe(false);
    expect(siteAllowed('', [''])).toBe(false);
    expect(siteAllowed(undefined, ['a.com'])).toBe(false);
  });

  it('adds and removes sites without mutating the input', () => {
    const base = ['a.com'];
    const added = withSite(base, 'WWW.B.com');
    expect(added).toEqual(['a.com', 'b.com']);
    expect(base).toEqual(['a.com']);
    expect(withSite(added, 'b.com')).toEqual(['a.com', 'b.com']);
    expect(withSite(base, '  ')).toEqual(['a.com']);
    expect(withoutSite(added, 'www.b.com')).toEqual(['a.com']);
    expect(added).toEqual(['a.com', 'b.com']);
  });
});

describe('allowingConfirm', () => {
  let session = newSessionAllowance();
  beforeEach(() => {
    session = newSessionAllowance();
  });

  const asker = (choice: ConfirmChoice) => vi.fn(async () => choice);

  it('returns false on deny and true on once, without remembering', async () => {
    const ask = asker('deny');
    const confirm = allowingConfirm(ask, session, makeDeps());
    expect(await confirm('Pay', 'click', 'a.com')).toBe(false);
    ask.mockResolvedValue('once');
    expect(await confirm('Pay', 'click', 'a.com')).toBe(true);
    expect(await confirm('Pay', 'click', 'a.com')).toBe(true);
    expect(ask).toHaveBeenCalledTimes(3);
    expect(session.clicksAllowed).toBe(false);
  });

  it('session choice stops asking for further clicks but not for upload or eval', async () => {
    const ask = asker('session');
    const confirm = allowingConfirm(ask, session, makeDeps());
    expect(await confirm('Pay', 'click', 'a.com')).toBe(true);
    expect(session.clicksAllowed).toBe(true);
    expect(await confirm('Buy', 'click', 'b.com')).toBe(true);
    expect(ask).toHaveBeenCalledTimes(1);
    await confirm('file', 'upload', 'a.com');
    await confirm('1+1', 'eval', 'a.com');
    expect(ask).toHaveBeenCalledTimes(3);
    expect(session.clicksAllowed).toBe(true);
  });

  it('a session choice in one chat does not carry over to another chat or client', async () => {
    const other = newSessionAllowance();
    const ask = asker('session');
    await allowingConfirm(ask, session, makeDeps())('Pay', 'click', 'a.com');

    const askOther = asker('deny');
    const allowed = await allowingConfirm(askOther, other, makeDeps())('Pay', 'click', 'a.com');

    expect(allowed).toBe(false);
    expect(askOther).toHaveBeenCalledTimes(1);
    expect(other.clicksAllowed).toBe(false);
  });

  it('site choice saves the normalized host and skips asking on that site', async () => {
    const deps = makeDeps();
    const ask = asker('site');
    const confirm = allowingConfirm(ask, session, deps);
    expect(await confirm('Pay', 'click', 'WWW.a.com')).toBe(true);
    expect(deps.saved).toEqual(['a.com']);
    expect(session.clicksAllowed).toBe(false);
  });

  it('skips asking for clicks on an already allowed site only', async () => {
    const ask = asker('deny');
    const confirm = allowingConfirm(ask, session, makeDeps(['a.com']));
    expect(await confirm('Pay', 'click', 'shop.a.com')).toBe(true);
    expect(ask).not.toHaveBeenCalled();
    expect(await confirm('Pay', 'click', 'b.com')).toBe(false);
    expect(await confirm('file', 'upload', 'a.com')).toBe(false);
    expect(await confirm('1+1', 'eval', 'a.com')).toBe(false);
    expect(ask).toHaveBeenCalledTimes(3);
  });

  it('treats a failing site list as empty and still asks', async () => {
    const ask = asker('once');
    const confirm = allowingConfirm(ask, session, { loadSites: async () => { throw new Error('boom'); }, saveSite: async () => {} });
    expect(await confirm('Pay', 'click', 'a.com')).toBe(true);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('still allows when saving the site fails, and warns', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const confirm = allowingConfirm(asker('site'), session, { loadSites: async () => [], saveSite: async () => { throw new Error('quota'); } });
    expect(await confirm('Pay', 'click', 'a.com')).toBe(true);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('treats site choice without a host as once', async () => {
    const deps = makeDeps();
    const confirm = allowingConfirm(asker('site'), session, deps);
    expect(await confirm('Pay', 'click', undefined)).toBe(true);
    expect(deps.saved).toEqual([]);
  });

  it('treats session or site answers for upload and eval as once', async () => {
    const deps = makeDeps();
    const confirm = allowingConfirm(asker('site'), session, deps);
    expect(await confirm('file', 'upload', 'a.com')).toBe(true);
    expect(deps.saved).toEqual([]);
    const confirm2 = allowingConfirm(asker('session'), session, deps);
    expect(await confirm2('1+1', 'eval', 'a.com')).toBe(true);
    expect(session.clicksAllowed).toBe(false);
  });
});

describe('siteAllowed with bare-label entries', () => {
  it('ignores an entry like "com" that would match a whole top-level domain', () => {
    // Arrange
    const sites = ['com', 'kr'];
    // Act + Assert
    expect(siteAllowed('shop.example.com', sites)).toBe(false);
    expect(siteAllowed('naver.kr', sites)).toBe(false);
  });

  it('still accepts localhost and IPv6 entries', () => {
    expect(siteAllowed('localhost:5173', ['localhost:5173'])).toBe(true);
    expect(siteAllowed('[::1]:8080', ['[::1]:8080'])).toBe(true);
  });
});
