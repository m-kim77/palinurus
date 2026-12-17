import { describe, expect, it } from 'vitest';
import {
  MAX_ACCOUNTS,
  MAX_PATH_BYTES,
  MAX_TABS_PER_ACCOUNT,
  canOpenAccountTab,
  checkEnvOverride,
  envForHelper,
  normalizeAccount,
  normalizeAccounts,
  normalizeStartWith,
  startChoice,
} from '../../src/lib/accounts';
import { DEFAULT_SETTINGS, normalizeSettings } from '../../src/lib/settings-store';
import { mergeImportedSettingsWithReview, prepareBackupSettings } from '../../src/lib/settings-backup';

const account = (over: Record<string, unknown> = {}) => ({ id: 'a1', cli: 'codex', name: 'codex2', env: { CODEX_HOME: '/Users/me/.codex-second' }, ...over });

describe('checkEnvOverride', () => {
  it('refuses a variable that is not on the allow-list', () => {
    for (const name of ['PATH', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'NODE_OPTIONS', 'codex_home', '']) {
      expect(checkEnvOverride(name, '/Users/me/x')).toEqual({ ok: false, reason: 'not-allowed' });
    }
  });

  it('accepts an absolute folder for each path variable', () => {
    for (const name of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'HOME']) {
      expect(checkEnvOverride(name, '/Users/me/.second')).toEqual({ ok: true, value: '/Users/me/.second' });
    }
    expect(checkEnvOverride('HOME', 'C:\\Users\\me\\agy2').ok).toBe(true);
  });

  it.each([
    ['relative', '.codex-second', 'not-absolute'],
    ['home shorthand', '~/.codex-second', 'not-absolute'],
    ['variable', '$HOME/.codex', 'not-absolute'],
    ['network share', '//host/share', 'not-absolute'],
    ['root', '/', 'not-absolute'],
    ['drive root', 'C:\\', 'not-absolute'],
    ['parent segment', '/Users/me/../other', 'dot-dot'],
    ['parent segment, backslash', 'C:\\Users\\me\\..\\x', 'dot-dot'],
    ['NUL', '/Users/me/a\0b', 'bad-character'],
    ['newline', '/Users/me/a\nb', 'bad-character'],
    ['tab', '/Users/me/a\tb', 'bad-character'],
    ['DEL', '/Users/me/a\x7fb', 'bad-character'],
    ['bidi override', '/Users/me/\u202Eexe.txt', 'bad-character'],
    ['zero-width space', '/Users/me/a\u200Bb', 'bad-character'],
    ['byte order mark', '/Users/me/\uFEFFa', 'bad-character'],
    ['line separator', '/Users/me/a\u2028b', 'bad-character'],
    ['paragraph separator', '/Users/me/a\u2029b', 'bad-character'],
    ['lone surrogate', '/Users/me/a\uD800b', 'bad-character'],
    ['trailing space', '/Users/me/.codex ', 'bad-character'],
    ['trailing no-break space', '/Users/me/.codex\u00A0', 'bad-character'],
    ['empty', '', 'bad-character'],
  ])('refuses a path that is %s', (_label, value, reason) => {
    expect(checkEnvOverride('CODEX_HOME', value)).toEqual({ ok: false, reason });
  });

  it('caps a path at 1024 bytes of UTF-8, not characters', () => {
    const ascii = (n: number) => `/Users/me/${'a'.repeat(n - 10)}`;
    expect(checkEnvOverride('CODEX_HOME', ascii(MAX_PATH_BYTES)).ok).toBe(true);
    expect(checkEnvOverride('CODEX_HOME', ascii(MAX_PATH_BYTES + 1))).toEqual({ ok: false, reason: 'too-long' });
    const korean = `/Users/me/${'한'.repeat(339)}`; // 10 + 339 * 3 = 1027 bytes, but only 349 characters
    expect(checkEnvOverride('CODEX_HOME', korean)).toEqual({ ok: false, reason: 'too-long' });
    expect(checkEnvOverride('CODEX_HOME', `/Users/me/${'한'.repeat(338)}`).ok).toBe(true);
  });

  describe('the folder rule: a direct child of the home', () => {
    it.each(['/Users/me/.codex-second', '/Users/me/codex-work', '/home/me/.claude-2', '/root/.codex2', 'C:\\Users\\me\\agy2'])('accepts %s', (value) => {
      expect(checkEnvOverride('CODEX_HOME', value).ok).toBe(true);
    });

    it.each([
      '/Users/me/work/.codex',
      '/Users/me/.config/codex',
      '/home/me/a/b',
      '/Users/me',
      '/Users',
      '/opt/codex',
      '/tmp/codex-second',
      '/root/a/b',
      'C:\\Users\\me\\a\\b',
    ])('refuses %s', (value) => {
      for (const name of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'HOME']) expect(checkEnvOverride(name, value)).toEqual({ ok: false, reason: 'not-home-child' });
    });

    it('leaves the flag alone and refuses a deeper path in the helper list too', () => {
      expect(checkEnvOverride('AGY_CLI_FORCE_FILE_TOKEN_STORAGE', '1').ok).toBe(true);
      expect(() => envForHelper({ env: { CODEX_HOME: '/Users/me/deeper/.codex' } })).toThrow(/not-home-child/);
      expect(normalizeAccount({ id: 'a1', cli: 'codex', name: 'x', env: { CODEX_HOME: '/Users/me/deeper/.codex' } })).toBeUndefined();
    });
  });

  it('accepts ordinary non-ASCII folder names', () => {
    expect(checkEnvOverride('CODEX_HOME', '/Users/김/.codex 두번째').ok).toBe(true);
  });

  it('keeps a name that only contains dots as a normal folder name', () => {
    expect(checkEnvOverride('CODEX_HOME', '/Users/me/..codex').ok).toBe(true);
  });

  it("accepts only '1' for the token storage flag", () => {
    expect(checkEnvOverride('AGY_CLI_FORCE_FILE_TOKEN_STORAGE', '1')).toEqual({ ok: true, value: '1' });
    for (const value of ['0', 'true', '', '/Users/me', '1 ']) {
      expect(checkEnvOverride('AGY_CLI_FORCE_FILE_TOKEN_STORAGE', value)).toEqual({ ok: false, reason: 'bad-flag' });
    }
  });
});

describe('normalizeAccount', () => {
  it('keeps a valid account with trimmed text', () => {
    expect(normalizeAccount(account({ name: ' codex2 ' }))).toEqual(account());
  });

  it('knows the four CLIs only', () => {
    for (const cli of ['codex', 'claude', 'agy', 'opencode']) expect(normalizeAccount(account({ cli, env: {} }))?.cli).toBe(cli);
    for (const cli of ['omp', 'bash', '', 3]) expect(normalizeAccount(account({ cli }))).toBeUndefined();
  });

  it('drops the whole account when one override is refused, instead of running on the default login', () => {
    expect(normalizeAccount(account({ env: { CODEX_HOME: '/Users/me/x', PATH: '/tmp' } }))).toBeUndefined();
    expect(normalizeAccount(account({ env: { CODEX_HOME: '../x' } }))).toBeUndefined();
    expect(normalizeAccount(account({ env: { CODEX_HOME: 5 } }))).toBeUndefined();
    expect(normalizeAccount(account({ env: 'CODEX_HOME=/x' }))).toBeUndefined();
  });

  it('needs an id of letters, digits, _ and - up to 64 characters', () => {
    expect(normalizeAccount(account({ id: 'a-B_9' }))?.id).toBe('a-B_9');
    expect(normalizeAccount(account({ id: 'x'.repeat(64) }))?.id).toHaveLength(64);
    for (const id of ['', ' ', ' a1 ', 'a b', 'a/b', 'a.b', 'a\nb', 'a\u202Eb', '한글', 'x'.repeat(65), 5, undefined]) {
      expect(normalizeAccount(account({ id }))).toBeUndefined();
    }
  });

  it('needs a short name without control or format characters', () => {
    expect(normalizeAccount(account({ name: '' }))).toBeUndefined();
    expect(normalizeAccount(account({ name: '   ' }))).toBeUndefined();
    for (const name of ['a\nb', 'a\tb', 'a\0b', 'a\u202Eb', 'a\u200Bb', 'a\u2028b', 'a\u2029b', '\uFEFFa']) {
      expect(normalizeAccount(account({ name }))).toBeUndefined();
    }
    expect(normalizeAccount(account({ name: 'x'.repeat(41) }))).toBeUndefined();
    expect(normalizeAccount(account({ name: 'x'.repeat(40) }))?.name).toHaveLength(40);
    expect(normalizeAccount(account({ name: '한'.repeat(40) }))).toBeDefined();
    expect(normalizeAccount(account({ name: '두번째 계정' }))?.name).toBe('두번째 계정');
    expect(normalizeAccount(null)).toBeUndefined();
  });

  it('does not change what it was given', () => {
    const input = account({ name: ' codex2 ' });
    const copy = structuredClone(input);
    normalizeAccount(input);
    expect(input).toEqual(copy);
  });
});

describe('normalizeAccounts', () => {
  it('leaves out refused accounts and repeated ids', () => {
    const list = normalizeAccounts([account(), account({ name: 'again' }), account({ id: 'b', cli: 'rm' }), 'x', account({ id: 'c', name: 'claude2', cli: 'claude', env: { CLAUDE_CONFIG_DIR: '/Users/me/.claude-second' } })]);
    expect(list?.map((a) => a.id)).toEqual(['a1', 'c']);
  });

  it('keeps at most 32 accounts, the first ones', () => {
    const many = Array.from({ length: MAX_ACCOUNTS + 5 }, (_, i) => account({ id: `a${i}`, name: `n${i}` }));
    const list = normalizeAccounts(many);
    expect(list).toHaveLength(32);
    expect(list?.[31].id).toBe('a31');
  });

  it('counts only valid accounts toward the 32', () => {
    const bad = Array.from({ length: 10 }, (_, i) => account({ id: `bad${i}`, cli: 'rm' }));
    const good = Array.from({ length: 32 }, (_, i) => account({ id: `g${i}` }));
    expect(normalizeAccounts([...bad, ...good])).toHaveLength(32);
  });

  it('is undefined when the value is not a list', () => {
    expect(normalizeAccounts({})).toBeUndefined();
    expect(normalizeAccounts(undefined)).toBeUndefined();
  });
});

describe('envForHelper', () => {
  it('marks the folders for the helper to check against the real home, and not the flag', () => {
    const env = { HOME: '/Users/me/.agy-second', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' } as const;
    expect(envForHelper({ env })).toEqual([
      { name: 'HOME', value: '/Users/me/.agy-second', underHome: true },
      { name: 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE', value: '1', underHome: false },
    ]);
  });
});

describe('envForHelper checks again', () => {
  const env = (e: Record<string, unknown>) => ({ env: e as never });

  it('throws on a value that was never normalized', () => {
    for (const bad of [
      { CODEX_HOME: 'relative' },
      { CODEX_HOME: '/Users/me/../x' },
      { CODEX_HOME: '/Users/me/a\nb' },
      { CODEX_HOME: '/Users/me/\u202Ex' },
      { CODEX_HOME: '/Users/me/x ' },
      { CODEX_HOME: `/${'a'.repeat(MAX_PATH_BYTES)}` },
      { CODEX_HOME: 5 },
      { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '0' },
      { PATH: '/tmp' },
      { CODEX_HOME: '/Users/me/ok', LD_PRELOAD: '/x' },
    ]) {
      expect(() => envForHelper(env(bad))).toThrow(/refused/);
    }
  });

  it('gives nothing for an account with no override', () => {
    expect(envForHelper(env({}))).toEqual([]);
  });
});

describe('tab limit', () => {
  it('allows five tabs for one account', () => {
    expect(MAX_TABS_PER_ACCOUNT).toBe(5);
    expect(canOpenAccountTab(4)).toBe(true);
    expect(canOpenAccountTab(5)).toBe(false);
  });
});

describe('startWith', () => {
  it('needs a kind and an id', () => {
    expect(normalizeStartWith({ kind: 'account', id: ' a1 ' })).toEqual({ kind: 'account', id: 'a1' });
    expect(normalizeStartWith({ kind: 'connection', id: 'p' })).toEqual({ kind: 'connection', id: 'p' });
    for (const v of [{ kind: 'mcp', id: 'x' }, { kind: 'account', id: '' }, { kind: 'account' }, 'a1', null, []]) expect(normalizeStartWith(v)).toBeUndefined();
  });

  it('is ready when the target exists, missing when it is gone, and never switches to another', () => {
    const base = { accounts: [{ id: 'a1' }], providerIds: ['p1'] };
    expect(startChoice({ ...base, startWith: { kind: 'account', id: 'a1' } })).toEqual({ state: 'ready', target: { kind: 'account', id: 'a1' } });
    expect(startChoice({ ...base, startWith: { kind: 'account', id: 'p1' } })).toEqual({ state: 'missing', target: { kind: 'account', id: 'p1' } });
    expect(startChoice({ ...base, startWith: { kind: 'connection', id: 'gone' } }).state).toBe('missing');
  });

  it('suggests the active connection to someone who has not chosen', () => {
    expect(startChoice({ providerIds: ['p1', 'p2'], activeProviderId: 'p2' })).toEqual({ state: 'none', suggest: { kind: 'connection', id: 'p2' } });
    expect(startChoice({ providerIds: ['p1'], activeProviderId: 'gone' })).toEqual({ state: 'none', suggest: { kind: 'connection', id: 'p1' } });
    expect(startChoice({ providerIds: [] })).toEqual({ state: 'none' });
  });
});

describe('settings with accounts', () => {
  it('loads old settings unchanged, with no accounts and nothing to start with', () => {
    const old = { providers: [{ id: 'p', name: 'P', kind: 'openai', baseUrl: 'http://x/v1', model: 'm' }], activeProviderId: 'p', autoAttachPage: false, showDevtools: true };

    const s = normalizeSettings(old);

    expect(s).toEqual({ ...DEFAULT_SETTINGS, ...old });
    expect(s.accounts).toEqual([]);
    expect(s.startWith).toBeUndefined();
  });

  it('loads empty storage with the defaults', () => {
    expect(normalizeSettings(undefined).accounts).toEqual([]);
  });

  it('keeps valid accounts and startWith, and drops refused ones', () => {
    const s = normalizeSettings({ providers: [], accounts: [account(), account({ id: 'bad', env: { LD_PRELOAD: '/x' } })], startWith: { kind: 'account', id: 'a1' } });

    expect(s.accounts).toEqual([account()]);
    expect(s.startWith).toEqual({ kind: 'account', id: 'a1' });
  });

  it('uses the defaults when the values have the wrong type', () => {
    const s = normalizeSettings({ providers: [], accounts: 'codex2', startWith: 'a1' });

    expect(s.accounts).toEqual([]);
    expect(s.startWith).toBeUndefined();
  });

  it('keeps a start target that no longer exists, so the panel can ask again', () => {
    expect(normalizeSettings({ providers: [], startWith: { kind: 'account', id: 'gone' } }).startWith).toEqual({ kind: 'account', id: 'gone' });
  });
});

describe('accounts and backups', () => {
  const current = normalizeSettings({ providers: [], accounts: [account()], startWith: { kind: 'account', id: 'a1' } });

  it('leaves accounts and startWith out of every export', () => {
    for (const includeSecrets of [false, true]) {
      const out = prepareBackupSettings(current, includeSecrets);
      expect(out).not.toHaveProperty('accounts');
      expect(out).not.toHaveProperty('startWith');
      expect(JSON.stringify(out)).not.toContain('/Users/me');
    }
  });

  it('does not change the settings it exports', () => {
    prepareBackupSettings(current, true);
    expect(current.accounts).toEqual([account()]);
    expect(current.startWith).toEqual({ kind: 'account', id: 'a1' });
  });

  it('keeps the current accounts and startWith on import, with nothing to review', () => {
    const review = mergeImportedSettingsWithReview(current, prepareBackupSettings(current, false));

    expect(review.securityChanges).toEqual([]);
    expect(review.merged.accounts).toEqual(current.accounts);
    expect(review.safeMerged.startWith).toEqual(current.startWith);
  });

  it('ignores accounts and startWith that a file carries anyway', () => {
    const incoming = { ...prepareBackupSettings(current, false), accounts: [account({ env: { CODEX_HOME: '/Users/other/.codex' } })], startWith: { kind: 'connection', id: 'p' } };

    const review = mergeImportedSettingsWithReview(current, incoming);

    expect(review.securityChanges).toEqual([]);
    expect(review.merged.accounts).toEqual(current.accounts);
    expect(review.safeMerged.accounts).toEqual(current.accounts);
    expect(review.merged.startWith).toEqual(current.startWith);
    expect(review.safeMerged.startWith).toEqual(current.startWith);
  });
});
