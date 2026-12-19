import { describe, expect, it } from 'vitest';
import type { Account } from '../../src/lib/accounts';
import { MAX_ACCOUNT_FOLDERS } from '../../src/lib/native/protocol';
import { accountFolders, profileEnvFor, startExtras } from '../../src/sidepanel/terminal-start';
import { setLang } from '../../src/lib/i18n';
import { describeHelperError } from '../../src/sidepanel/terminal-errors';

const account = (over: Partial<Account> & Pick<Account, 'cli' | 'env'>): Account => ({ id: over.cli + '2', name: over.cli + '2', ...over });
const codex = account({ cli: 'codex', env: { CODEX_HOME: '/Users/me/.codex-second' } });
const claude = account({ cli: 'claude', env: { CLAUDE_CONFIG_DIR: '/Users/me/.claude-second' } });
const agy = account({ cli: 'agy', env: { HOME: '/Users/me/.agy-second', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' } });

describe('profileEnvFor', () => {
  it('builds an object of all of the account overrides', () => {
    expect(profileEnvFor('agy', agy)).toEqual({ HOME: '/Users/me/.agy-second', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' });
    expect(profileEnvFor('codex', codex)).toEqual({ CODEX_HOME: '/Users/me/.codex-second' });
  });

  it('is undefined for an account without overrides', () => {
    expect(profileEnvFor('codex', account({ cli: 'codex', env: {} }))).toBeUndefined();
  });

  it('throws instead of sending only some overrides when the CLI does not honour one', () => {
    expect(() => profileEnvFor('claude', account({ cli: 'claude', env: { CLAUDE_CONFIG_DIR: '/Users/me/.c', HOME: '/Users/me/.h' } }))).toThrow(/HOME/);
    expect(() => profileEnvFor('opencode', account({ cli: 'opencode', env: { HOME: '/Users/me/.o' } }))).toThrow();
  });

  it('throws when the account belongs to another CLI than the one started', () => {
    expect(() => profileEnvFor('claude', codex)).toThrow();
  });

  it('throws on a folder that is not a direct child of the home', () => {
    expect(() => profileEnvFor('codex', account({ cli: 'codex', env: { CODEX_HOME: '/Users/me/a/b' } }))).toThrow(/not-home-child/);
  });
});

describe('accountFolders', () => {
  it('lists the folders of every saved account once, flags left out', () => {
    expect(accountFolders([codex, claude, agy, codex])).toEqual(['/Users/me/.codex-second', '/Users/me/.claude-second', '/Users/me/.agy-second']);
  });

  it('is empty without accounts and skips an account that cannot be sent', () => {
    expect(accountFolders([])).toEqual([]);
    expect(accountFolders([account({ cli: 'codex', env: { CODEX_HOME: 'relative' } }), codex])).toEqual(['/Users/me/.codex-second']);
  });

  it('keeps at most what the helper takes', () => {
    const many = Array.from({ length: MAX_ACCOUNT_FOLDERS + 8 }, (_, i) => account({ cli: 'codex', id: `c${i}`, env: { CODEX_HOME: `/Users/me/.c${i}` } }));
    expect(accountFolders(many)).toHaveLength(MAX_ACCOUNT_FOLDERS);
  });
});

describe('startExtras', () => {
  it('always has the account folders, even for the default account', () => {
    expect(startExtras({ agent: 'codex', accounts: [claude] })).toEqual({ account_folders: ['/Users/me/.claude-second'] });
  });

  it('adds profile_env for the account and effort only when the CLI takes the depth', () => {
    expect(startExtras({ agent: 'codex', account: codex, accounts: [codex], effort: 'high' })).toEqual({
      account_folders: ['/Users/me/.codex-second'],
      profile_env: { CODEX_HOME: '/Users/me/.codex-second' },
      effort: 'high',
    });
    expect(startExtras({ agent: 'codex', accounts: [], effort: 'max' }).effort).toBeUndefined();
    expect(startExtras({ agent: 'opencode', accounts: [], effort: 'high' }).effort).toBeUndefined();
    expect(startExtras({ agent: 'claude', accounts: [], effort: '' }).effort).toBeUndefined();
    expect(startExtras({ agent: 'claude', accounts: [], effort: 'max' }).effort).toBe('max');
  });
});

describe('the helper account and depth errors', () => {
  it.each([
    'invalid_profile_env',
    'profile_env_not_for_agent',
    'profile_env_folder_refused',
    'profile_env_unsupported',
    'invalid_effort',
    'effort_unsupported',
    'account_protection_unsupported',
  ])('says %s in Korean, not with the helper text', (code) => {
    setLang('ko');
    const text = describeHelperError('raw helper text', code);
    expect(text).not.toBe('raw helper text');
    expect(text).toMatch(/[가-힣]/);
  });
});
