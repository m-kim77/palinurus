import { describe, expect, it } from 'vitest';
import { accountFromSuggestion, suggestAccounts } from '../../src/lib/accounts-alias';

describe('suggestAccounts: the examples of the design', () => {
  const text = [
    'codex2  = CODEX_HOME="$HOME/.codex-second" codex',
    'claude2 = CLAUDE_CONFIG_DIR=~/.claude-second claude',
    'agy2    = HOME="$HOME/.agy-second" AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy',
  ].join('\n');

  it('suggests one account per line', () => {
    const list = suggestAccounts(text);

    expect(list).toEqual([
      { alias: 'codex2', cli: 'codex', line: 1, env: [{ name: 'CODEX_HOME', value: '.codex-second', homeRelative: true }] },
      { alias: 'claude2', cli: 'claude', line: 2, env: [{ name: 'CLAUDE_CONFIG_DIR', value: '.claude-second', homeRelative: true }] },
      {
        alias: 'agy2',
        cli: 'agy',
        line: 3,
        env: [
          { name: 'HOME', value: '.agy-second', homeRelative: true },
          { name: 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE', value: '1', homeRelative: false },
        ],
      },
    ]);
  });
});

describe('suggestAccounts: real shell alias lines', () => {
  const one = (line: string) => suggestAccounts(line)[0];

  it('reads alias lines with the body in single or double quotes', () => {
    expect(one(`alias codex3='CODEX_HOME="$HOME/.codex-3" codex'`)?.env).toEqual([{ name: 'CODEX_HOME', value: '.codex-3', homeRelative: true }]);
    expect(one(`alias codex3="CODEX_HOME=\\"$HOME/.codex-3\\" codex"`)?.env[0].value).toBe('.codex-3');
    expect(one(`alias oc2='HOME=\${HOME}/.oc2 opencode'`)).toMatchObject({ cli: 'opencode', env: [{ name: 'HOME', value: '.oc2', homeRelative: true }] });
  });

  it('keeps an absolute value as it is', () => {
    expect(one(`alias codex2='CODEX_HOME=/Users/me/.codex-second codex'`)?.env).toEqual([{ name: 'CODEX_HOME', value: '/Users/me/.codex-second', homeRelative: false }]);
  });

  it('skips comments and lines that are not aliases', () => {
    const text = ['# codex2 = CODEX_HOME=~/.x codex', 'export PATH=$PATH:/x', 'cd ~/work', '', '   ', 'alias ll="ls -l"'].join('\n');
    expect(suggestAccounts(text)).toEqual([]);
  });

  it('reads the lines of a file with Windows line ends and counts lines from 1', () => {
    expect(suggestAccounts('# x\r\ncodex2 = CODEX_HOME=~/.c codex\r\n').map((s) => s.line)).toEqual([2]);
  });

  it('suggests an alias name once', () => {
    expect(suggestAccounts('c2 = CODEX_HOME=~/.a codex\nc2 = CODEX_HOME=~/.b codex')).toHaveLength(1);
    expect(suggestAccounts('c2 = CODEX_HOME=~/.a codex\nc2 = CODEX_HOME=~/.b codex')[0].env[0].value).toBe('.a');
  });
});

describe('suggestAccounts: what is refused', () => {
  const none = (line: string) => expect(suggestAccounts(line)).toEqual([]);

  it('skips a line with a variable that is not allowed, even next to an allowed one', () => {
    none('x = LD_PRELOAD=/tmp/evil.so codex');
    none('x = PATH=/tmp:$PATH codex');
    none('x = CODEX_HOME=~/.x NODE_OPTIONS=--inspect codex');
    none('x = codex_home=~/.x codex');
  });

  it('skips a command that is not a known CLI', () => {
    none('x = CODEX_HOME=~/.x bash');
    none('x = CODEX_HOME=~/.x omp');
    none('x = CODEX_HOME=~/.x /usr/bin/codex');
    none('x = CODEX_HOME=~/.x codex --yolo');
    none('x = CODEX_HOME=~/.x codex2');
  });

  it('skips an alias with no override, since it is no account', () => {
    none('c = codex');
    none('alias cc="claude"');
  });

  it('skips a line that chains or substitutes commands', () => {
    none('x = CODEX_HOME=~/.x codex; rm -rf ~');
    none('x = CODEX_HOME=~/.x codex && echo hi');
    none('x = CODEX_HOME=$(mktemp -d) codex');
    none('x = CODEX_HOME=`mktemp -d` codex');
    none('x = CODEX_HOME="$(mktemp -d)" codex');
    none('x = CODEX_HOME=~/.x codex | tee log');
    none('x = CODEX_HOME=~/.x codex > log');
    none('x = CODEX_HOME="~/.x codex');
  });

  it('skips values that are not a folder under a known home', () => {
    none('x = CODEX_HOME=relative/dir codex');
    none('x = CODEX_HOME=~other/.x codex');
    none('x = CODEX_HOME=$OTHER/.x codex');
    none('x = CODEX_HOME=~ codex');
    none('x = CODEX_HOME=$HOME codex');
    none('x = CODEX_HOME=~/../other codex');
    none('x = CODEX_HOME=/Users/me/../other codex');
    none('x = CODEX_HOME=/ codex');
    none('x = CODEX_HOME= codex');
  });

  it("skips the token storage flag unless it is '1'", () => {
    none('x = AGY_CLI_FORCE_FILE_TOKEN_STORAGE=0 agy');
    none('x = AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true agy');
  });

  it('skips the same variable twice and an alias name that is too long', () => {
    none('x = CODEX_HOME=~/.a CODEX_HOME=~/.b codex');
    none(`${'n'.repeat(41)} = CODEX_HOME=~/.a codex`);
  });
});

describe('accountFromSuggestion', () => {
  const [s] = suggestAccounts('agy2 = HOME="$HOME/.agy-second" AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy');

  it('fills the home folder in and gives a normal account', () => {
    expect(accountFromSuggestion(s, 'a1', '/Users/me/')).toEqual({
      id: 'a1',
      cli: 'agy',
      name: 'agy2',
      env: { HOME: '/Users/me/.agy-second', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' },
    });
  });

  it('makes nothing while the home folder is unknown or not a folder path', () => {
    expect(accountFromSuggestion(s, 'a1')).toBeUndefined();
    expect(accountFromSuggestion(s, 'a1', 'me')).toBeUndefined();
    expect(accountFromSuggestion(s, 'a1', '/Users/../root')).toBeUndefined();
  });

  it('needs no home for a suggestion with absolute values only', () => {
    const [abs] = suggestAccounts('c2 = CODEX_HOME=/Users/me/.c codex');
    expect(accountFromSuggestion(abs, 'a2')?.env).toEqual({ CODEX_HOME: '/Users/me/.c' });
  });
});
