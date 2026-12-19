import { beforeEach, describe, expect, it } from 'vitest';
import { MAX_TABS_PER_ACCOUNT, type Account } from '../../src/lib/accounts';
import { setLang } from '../../src/lib/i18n';
import { MAX_CLI_SESSIONS, defaultAccountId, hasCandidates, newSessionCandidates, type CandidateInput, type OpenSession } from '../../src/sidepanel/sessions/newSessionCandidates';

const providers = [
  { id: 'p1', name: 'Ollama', model: 'qwen3:14b' },
  { id: 'p2', name: 'DeepSeek', model: 'deepseek-v4-flash' },
];
const accounts: Account[] = [
  { id: 'codex2', cli: 'codex', name: 'codex2', env: { CODEX_HOME: '/Users/me/.codex-second' } },
  { id: 'agy2', cli: 'agy', name: 'agy2', env: { HOME: '/Users/me/.agy-second', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' } },
  { id: 'plain', cli: 'claude', name: 'work', env: {} },
];
const input = (over: Partial<CandidateInput> = {}): CandidateInput => ({
  terminalEnabled: true,
  helperPresent: true,
  installedClis: ['codex', 'claude', 'agy', 'opencode'],
  accounts,
  providers,
  open: [],
  ...over,
});
const cliOpen = (accountId: string, n: number): OpenSession[] => Array.from({ length: n }, () => ({ kind: 'cli', accountId }));

describe('newSessionCandidates', () => {
  beforeEach(() => setLang('ko'));

  it('lists the models and the installed CLIs grouped with their accounts', () => {
    const c = newSessionCandidates(input());

    expect(c.models.map((m) => m.name)).toEqual(['Ollama', 'DeepSeek']);
    expect(c.clis.map((g) => g.cli)).toEqual(['codex', 'claude', 'agy', 'opencode']);
    expect(c.clis[0]?.accounts.map((a) => a.name)).toEqual(['Codex', 'codex2']);
    expect(c.clis[0]?.accounts.map((a) => a.accountId)).toEqual([defaultAccountId('codex'), 'codex2']);
    expect(c.clis[2]?.accounts.map((a) => a.name)).toEqual(['agy', 'agy2']);
  });

  it('describes the default login and the override of an account', () => {
    const c = newSessionCandidates(input());

    expect(c.clis[0]?.accounts[0]?.detail).toBe('기본 계정');
    expect(c.clis[0]?.accounts[1]?.detail).toBe('CODEX_HOME=/Users/me/.codex-second');
    expect(c.clis[1]?.accounts[1]?.detail).toBe('');
  });

  it.each([
    ['the terminal is off', { terminalEnabled: false }],
    ['the helper is missing', { helperPresent: false }],
    ['nothing is installed', { installedClis: [] }],
  ])('offers models only when %s', (_why, over) => {
    const c = newSessionCandidates(input(over));

    expect(c.clis).toEqual([]);
    expect(c.models).toHaveLength(2);
  });

  it('leaves out a CLI that is not installed, with its accounts', () => {
    const c = newSessionCandidates(input({ installedClis: ['codex'] }));

    expect(c.clis.map((g) => g.cli)).toEqual(['codex']);
  });

  it('ignores helper agents that are not account CLIs', () => {
    const c = newSessionCandidates(input({ installedClis: ['codex', 'gemini', 'rm -rf'] }));

    expect(c.clis.map((g) => g.cli)).toEqual(['codex']);
  });

  it('is empty without models, helper or terminal', () => {
    const c = newSessionCandidates(input({ providers: [], helperPresent: false }));

    expect(hasCandidates(c)).toBe(false);
  });

  it('keeps an account enabled up to the fifth tab', () => {
    const c = newSessionCandidates(input({ open: cliOpen('codex2', MAX_TABS_PER_ACCOUNT - 1) }));

    const a = c.clis[0]?.accounts[1];
    expect(a?.openTabs).toBe(4);
    expect(a?.disabled).toBe(false);
    expect(a?.reason).toBeUndefined();
  });

  it('disables the sixth tab of an account with a reason', () => {
    const c = newSessionCandidates(input({ open: cliOpen('codex2', MAX_TABS_PER_ACCOUNT) }));

    const a = c.clis[0]?.accounts[1];
    expect(a?.disabled).toBe(true);
    expect(a?.reason).toBe('이 계정은 5개까지 열 수 있습니다');
  });

  it('counts tabs per account, not per CLI', () => {
    const open = [...cliOpen(defaultAccountId('codex'), 5), ...cliOpen('codex2', 1)];

    const [def, second] = newSessionCandidates(input({ open })).clis[0]?.accounts ?? [];

    expect(def?.disabled).toBe(true);
    expect(second?.disabled).toBe(false);
  });

  it('does not count chat tabs against an account, and chat tabs have no cap', () => {
    const open: OpenSession[] = Array.from({ length: 8 }, () => ({ kind: 'chat', providerId: 'p1' }));

    const c = newSessionCandidates(input({ open }));

    expect(c.models[0]?.openTabs).toBe(8);
    expect(c.clis.flatMap((g) => g.accounts).every((a) => !a.disabled && a.openTabs === 0)).toBe(true);
  });

  it('disables every CLI start once the helper’s total is reached, with its own reason', () => {
    const open = [...cliOpen('codex2', 3), ...cliOpen('agy2', 3), ...cliOpen(defaultAccountId('claude'), MAX_CLI_SESSIONS - 6)];

    const c = newSessionCandidates(input({ open }));
    const all = c.clis.flatMap((g) => g.accounts);

    expect(all.every((a) => a.disabled)).toBe(true);
    expect(c.clis[0]?.accounts[1]?.reason).toBe('터미널은 모두 합쳐 8개까지 열 수 있습니다');
    expect(c.models.length).toBe(2);
  });

  it('allows a start with one session left under the total', () => {
    const open = [...cliOpen('codex2', 4), ...cliOpen('agy2', MAX_CLI_SESSIONS - 5)];

    const all = newSessionCandidates(input({ open })).clis.flatMap((g) => g.accounts);

    expect(all.filter((a) => a.disabled).map((a) => a.accountId)).toEqual([]);
  });

  it('names the account limit first when both limits apply', () => {
    const open = [...cliOpen('codex2', 5), ...cliOpen('agy2', 3)];

    expect(newSessionCandidates(input({ open })).clis[0]?.accounts[1]?.reason).toBe('이 계정은 5개까지 열 수 있습니다');
  });

  it('does not count chat tabs toward the total', () => {
    const open: OpenSession[] = Array.from({ length: 10 }, () => ({ kind: 'chat', providerId: 'p1' }));

    expect(newSessionCandidates(input({ open })).clis.flatMap((g) => g.accounts).some((a) => a.disabled)).toBe(false);
  });

  it('carries a CLI’s seen folder-protection warning (orange or red) to its group, and nothing when it is protected or unknown', () => {
    const red = { status: 'red' as const, reasons: ['샌드박스를 켤 수 없습니다'], needs_confirm: true };
    const c = newSessionCandidates(input({ protectionOf: { codex: red, claude: { status: 'green', reasons: [], needs_confirm: false } } }));

    expect(c.clis.find((g) => g.cli === 'codex')?.protection).toEqual(red);
    expect(c.clis.find((g) => g.cli === 'claude')?.protection).toBeUndefined();
    expect(c.clis.find((g) => g.cli === 'agy')?.protection).toBeUndefined();
  });
});
