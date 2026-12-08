import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  allowingConfirm,
  canAllowBeyondOnce,
  hostOfUrl,
  newSessionAllowance,
  originOfUrl,
  parseSiteOrigin,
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

  it('normalizes site keys to origins and migrates legacy host-only entries to https://', () => {
    expect(siteKey('https://Shop.com:443')).toBe('https://shop.com');
    expect(siteKey('http://example.com:8080/path')).toBe('http://example.com:8080');
    expect(siteKey('  example.com ')).toBe('https://example.com');
    expect(siteKey('www.example.com')).toBe('https://www.example.com');
    expect(siteKey(undefined)).toBe('');
    expect(siteKey('')).toBe('');
    expect(siteKey('com')).toBe('');
    expect(parseSiteOrigin('https://example.com')).toBe('https://example.com');
    expect(parseSiteOrigin('http://localhost:5173')).toBe('http://localhost:5173');
    expect(parseSiteOrigin('example.com')).toBe('');
    expect(parseSiteOrigin('https://example.com/path')).toBe('');
  });

  it('extracts the origin (and host) of http(s) urls only', () => {
    expect(originOfUrl('https://www.a.com:8080/x?y=1')).toBe('https://www.a.com:8080');
    expect(originOfUrl('http://a.com/p')).toBe('http://a.com');
    expect(originOfUrl('chrome://settings')).toBeUndefined();
    expect(originOfUrl('not a url')).toBeUndefined();
    expect(originOfUrl('')).toBeUndefined();
    expect(originOfUrl(undefined)).toBeUndefined();
    expect(hostOfUrl('https://www.a.com:8080/x?y=1')).toBe('www.a.com:8080');
  });

  it('matches only the exact same origin (never subdomains or http downgrade)', () => {
    expect(siteAllowed('https://example.com', ['https://example.com'])).toBe(true);
    // Legacy host-only stored value migrates to https://example.com
    expect(siteAllowed('https://example.com', ['example.com'])).toBe(true);
    expect(siteAllowed('https://evil.example.com', ['example.com'])).toBe(false);
    expect(siteAllowed('http://example.com', ['example.com'])).toBe(false);
    expect(siteAllowed('https://evil.example.com', ['https://example.com'])).toBe(false);
    expect(siteAllowed('http://example.com', ['https://example.com'])).toBe(false);
    expect(siteAllowed('https://www.example.com', ['https://example.com'])).toBe(false);
    expect(siteAllowed('https://example.com:8443', ['https://example.com'])).toBe(false);
    expect(siteAllowed('', [''])).toBe(false);
    expect(siteAllowed(undefined, ['https://example.com'])).toBe(false);
  });

  it('adds and removes origins without mutating the input', () => {
    const base = ['https://a.com'];
    const added = withSite(base, 'https://WWW.B.com');
    expect(added).toEqual(['https://a.com', 'https://www.b.com']);
    expect(base).toEqual(['https://a.com']);
    expect(withSite(added, 'https://www.b.com')).toEqual(['https://a.com', 'https://www.b.com']);
    expect(withSite(base, '  ')).toEqual(['https://a.com']);
    expect(withoutSite(added, 'https://www.b.com')).toEqual(['https://a.com']);
    expect(added).toEqual(['https://a.com', 'https://www.b.com']);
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

  it('site choice saves the normalized origin and skips asking on that exact origin', async () => {
    const deps = makeDeps();
    const ask = asker('site');
    const confirm = allowingConfirm(ask, session, deps);
    expect(await confirm('Pay', 'click', 'https://WWW.a.com')).toBe(true);
    expect(deps.saved).toEqual(['https://www.a.com']);
    expect(session.clicksAllowed).toBe(false);
  });

  it('skips asking for clicks on an already allowed exact origin only', async () => {
    const ask = asker('deny');
    const confirm = allowingConfirm(ask, session, makeDeps(['https://a.com']));
    expect(await confirm('Pay', 'click', 'https://a.com')).toBe(true);
    expect(ask).not.toHaveBeenCalled();
    expect(await confirm('Pay', 'click', 'https://shop.a.com')).toBe(false);
    expect(await confirm('Pay', 'click', 'http://a.com')).toBe(false);
    expect(await confirm('Pay', 'click', 'https://b.com')).toBe(false);
    expect(await confirm('file', 'upload', 'https://a.com')).toBe(false);
    expect(await confirm('1+1', 'eval', 'https://a.com')).toBe(false);
    expect(ask).toHaveBeenCalledTimes(5);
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

  it('still accepts localhost and IPv6 origins', () => {
    expect(siteAllowed('http://localhost:5173', ['http://localhost:5173'])).toBe(true);
    expect(siteAllowed('https://[::1]:8080', ['https://[::1]:8080'])).toBe(true);
    expect(siteAllowed('http://[::1]:8080', ['https://[::1]:8080'])).toBe(false);
  });
});
