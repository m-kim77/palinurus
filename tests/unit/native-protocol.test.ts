import { describe, expect, it } from 'vitest';
import {
  AGENT_EFFORT_LEVELS,
  MAX_ACCOUNT_FOLDERS,
  EFFORT_LEVELS,
  effortAllowed,
  fromExtensionPage,
  isPickedPath,
  MAX_ATTACH_BASE64_LENGTH,
  MAX_NATIVE_PAYLOAD_BYTES,
  parseExtMessage,
  parseHelperMessage,
  parsePanelMessage,
  type ExtToHelperMessage,
  type HelperToExtMessage,
} from '../../src/lib/native/protocol';

describe('parseHelperMessage (Helper -> Extension)', () => {
  it('accepts every valid 4.1 helper message variant', () => {
    const valid: HelperToExtMessage[] = [
      {
        type: 'hello',
        version: '0.1.3',
        os: 'darwin',
        agents: [{ id: 'claude', version: '1.2.3', tier: 'full', modes: ['assistant', 'developer'] }],
        session: { session_id: 's1', workspace_id: 'w1', agent: 'claude', activity: 'busy', task_id: 't1' },
      },
      {
        type: 'hello',
        version: '0.1.3',
        os: 'darwin',
        agents: [],
        session: null,
      },
      {
        type: 'workspaces',
        workspaces: [{ workspace_id: 'w1', mode: 'assistant', name: 'Moving', last_used: '2026-12-14T00:00:00Z' }],
      },
      {
        type: 'workspaces',
        workspaces: [{ workspace_id: 'w2', mode: 'developer', name: 'App', last_used: '2026-12-14T01:00:00Z' }],
        workspace_id: 'w2',
        seq: 0,
        done: true,
      },
      { type: 'started', session_id: 's1', workspace_id: 'w1', agent: 'claude' },
      { type: 'event', session_id: 's1', event: 'pty_output', data: 'aGVsbG8=' },
      { type: 'replay', session_id: 's1', data: 'aGVsbG8=', seq: 1, done: true },
      { type: 'activity', session_id: 's1', state: 'busy' },
      { type: 'activity', session_id: 's1', state: 'idle' },
      { type: 'task_changed', session_id: 's1', task_id: 't1', title: 'Apply', status: 'waiting_browser' },
      { type: 'browser_waiting', session_id: 's1', request_id: 'r1', tool: 'get_page' },
      { type: 'browser_resumed', session_id: 's1', request_id: 'r1', tool: 'get_page' },
      { type: 'exit', session_id: 's1', code: 0 },
      { type: 'error', message: 'helper error', code: 'E_TEST', session_id: 's1' },
    ];

    for (const msg of valid) {
      expect(parseHelperMessage(msg)).toEqual(msg);
    }
  });

  it('accepts an error without a message as an empty message so the panel can show its generic text', () => {
    expect(parseHelperMessage({ type: 'error', code: 'start_failed' })).toEqual({ type: 'error', message: '', code: 'start_failed' });
    expect(parseHelperMessage({ type: 'error', message: '' })).toEqual({ type: 'error', message: '' });
  });

  it('strips unexpected fields including filesystem paths from workspaces', () => {
    const parsed = parseHelperMessage({
      type: 'workspaces',
      workspaces: [
        {
          workspace_id: 'w1',
          mode: 'assistant',
          name: 'Personal',
          last_used: '2026-12-14T10:00:00Z',
          path: '/Users/secret/Palinurus',
          extra: 'ignored',
        },
      ],
      extraTop: 123,
    });
    expect(parsed).toEqual({
      type: 'workspaces',
      workspaces: [
        {
          workspace_id: 'w1',
          mode: 'assistant',
          name: 'Personal',
          last_used: '2026-12-14T10:00:00Z',
        },
      ],
    });
    expect('path' in (parsed as Extract<HelperToExtMessage, { type: 'workspaces' }>).workspaces[0]).toBe(false);
  });

  it('rejects non-objects, unknown types, and malformed payloads from untrusted helper', () => {
    const bad: unknown[] = [
      null,
      undefined,
      'hello',
      42,
      [],
      {},
      { type: 'unknown_type' },
      { type: 'hello', version: 123, os: 'darwin', agents: [] },
      { type: 'hello', version: '0.1.3', os: 'darwin', agents: [{ id: 'claude', tier: 'root' }] },
      { type: 'workspaces', workspaces: [{ workspace_id: 'w1', mode: 'invalid', name: 'x', last_used: '' }] },
      { type: 'workspaces', workspaces: [], workspace_id: '' },
      { type: 'workspaces', workspaces: [], seq: -1 },
      { type: 'workspaces', workspaces: [], seq: 1.5 },
      { type: 'workspaces', workspaces: [], done: 'yes' },
      { type: 'started', session_id: '', workspace_id: 'w1', agent: 'claude' },
      { type: 'event', session_id: 's1', event: 'shell_exec', data: 'aGVsbG8=' },
      { type: 'event', session_id: 's1', event: 'pty_output', data: 'not valid base64!!!' },
      { type: 'event', session_id: 's1', event: 'pty_output', data: 'A'.repeat(MAX_NATIVE_PAYLOAD_BYTES + 4) },
      { type: 'replay', session_id: 's1', data: '!!!' },
      { type: 'replay', session_id: 's1', data: 'aGVsbG8=', seq: -1 },
      { type: 'activity', session_id: 's1', state: 'sleeping' },
      { type: 'task_changed', task_id: 't1', title: 'x', status: 'bogus' },
      { type: 'browser_waiting', request_id: '', tool: 'click' },
      { type: 'browser_waiting', request_id: 'r1', tool: '' },
      { type: 'browser_resumed', request_id: '' },
      { type: 'exit', session_id: 's1', code: '0' },
      { type: 'exit', session_id: 's1', code: 1.5 },
      { type: 'error', message: 5 },
    ];

    for (const item of bad) {
      expect(parseHelperMessage(item)).toBeNull();
    }
  });
});

describe('parseHelperMessage hello sessions[]', () => {
  const base = { type: 'hello', version: '0.1.3', os: 'darwin', agents: [] };
  const entry = (id: string, extra: Record<string, unknown> = {}) => ({
    session_id: id, workspace_id: 'w1', agent: 'codex', activity: 'idle', ...extra,
  });

  it('accepts sessions[] next to the current session and keeps each entry clean', () => {
    const protection = { status: 'green', reasons: [], needs_confirm: false };
    const parsed = parseHelperMessage({
      ...base,
      session: entry('s2'),
      sessions: [entry('s1', { task_id: 't1', protection, path: '/Users/x' }), entry('s2')],
    });
    expect(parsed).toEqual({
      ...base,
      session: entry('s2'),
      sessions: [entry('s1', { task_id: 't1', protection }), entry('s2')],
    });
  });

  it('accepts a list longer than the helper cap up to the sanity bound', () => {
    const sessions = Array.from({ length: 32 }, (_, i) => entry(`s${i}`));
    expect(parseHelperMessage({ ...base, sessions })).toEqual({ ...base, sessions });
  });

  it('accepts an empty list and drops only a bad protection status', () => {
    expect(parseHelperMessage({ ...base, session: null, sessions: [] })).toEqual({ ...base, session: null, sessions: [] });
    const parsed = parseHelperMessage({ ...base, sessions: [entry('s1', { protection: { status: 'purple' } })] });
    expect(parsed).toEqual({ ...base, sessions: [entry('s1')] });
  });

  it('still accepts an older hello without sessions', () => {
    const old = { ...base, session: entry('s1') };
    const parsed = parseHelperMessage(old);
    expect(parsed).toEqual(old);
    expect(parsed && 'sessions' in parsed).toBe(false);
  });

  it('rejects malformed sessions[]', () => {
    const bad: unknown[] = [
      'nope',
      {},
      null,
      [null],
      [entry('')],
      [{ session_id: 's1', agent: 'codex' }],
      [entry('s1', { activity: 'sleeping' })],
      [entry('s1', { task_id: '' })],
      [entry('s1'), entry('s1')],
      Array.from({ length: 33 }, (_, i) => entry(`s${i}`)),
    ];
    for (const sessions of bad) {
      expect(parseHelperMessage({ ...base, sessions }), JSON.stringify(sessions)).toBeNull();
    }
  });
});

describe('parseExtMessage remove_workspace delete_data', () => {
  it('keeps only a real true boolean and omits it otherwise', () => {
    expect(parseExtMessage({ type: 'remove_workspace', workspace_id: 'w1', delete_data: true }))
      .toEqual({ type: 'remove_workspace', workspace_id: 'w1', delete_data: true });
    for (const value of [false, undefined, 'true', 1, null, {}]) {
      expect(parseExtMessage({ type: 'remove_workspace', workspace_id: 'w1', delete_data: value }))
        .toEqual({ type: 'remove_workspace', workspace_id: 'w1' });
    }
  });
});

describe('parseExtMessage (Extension -> Helper)', () => {
  it('accepts every valid 4.1 extension message variant', () => {
    const valid: ExtToHelperMessage[] = [
      { type: 'hello', version: '0.1.3' },
      { type: 'list_workspaces' },
      { type: 'add_workspace', mode: 'assistant', name: 'Home' },
      { type: 'open_folder', workspace_id: 'w1' },
      { type: 'remove_workspace', workspace_id: 'w1' },
      { type: 'remove_workspace', workspace_id: 'w1', delete_data: true },
      {
        type: 'init_workspace',
        workspace_id: 'w1',
        tools: [
          { name: 'get_page', category: 'read' },
          { name: 'evaluate_js', category: 'high_risk' },
        ],
      },
      {
        type: 'start',
        workspace_id: 'w1',
        agent: 'claude',
        task_id: 't1',
        resume: true,
        cols: 100,
        rows: 30,
        mcp: { port: 18741, token: 'secret-token' },
      },
      { type: 'input', session_id: 's1', data: 'ls\n' },
      { type: 'resize', session_id: 's1', cols: 80, rows: 24 },
      { type: 'replay', session_id: 's1' },
      { type: 'stop', session_id: 's1' },
      { type: 'audit', action: 'approve_click', session_id: 's1', workspace_id: 'w1', details: { tool: 'click' } },
    ];

    for (const msg of valid) {
      expect(parseExtMessage(msg)).toEqual(msg);
    }
  });

  it('strips unexpected fields like command/args/path from start messages', () => {
    const parsed = parseExtMessage({
      type: 'start',
      workspace_id: 'w1',
      agent: 'claude',
      cols: 80,
      rows: 24,
      mcp: { port: 18741, token: 'tok' },
      command: '/bin/sh',
      args: ['-c', 'evil'],
      path: '/etc',
    });
    expect(parsed).toEqual({
      type: 'start',
      workspace_id: 'w1',
      agent: 'claude',
      cols: 80,
      rows: 24,
      mcp: { port: 18741, token: 'tok' },
    });
  });

  describe('account and thinking depth fields', () => {
    const base = { type: 'start', workspace_id: 'w1', agent: 'codex', cols: 80, rows: 24, mcp: { port: 18741, token: 'tok' } };

    it('passes an account env and an effort through on start', () => {
      const profile_env = { CODEX_HOME: '/Users/me/codex-work' };
      expect(parseExtMessage({ ...base, profile_env, effort: 'high' })).toEqual({ ...base, profile_env, effort: 'high' });
      const agy = { HOME: '/Users/me/agy-work', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' };
      expect(parseExtMessage({ ...base, agent: 'agy', profile_env: agy })).toEqual({ ...base, agent: 'agy', profile_env: agy });
      expect(parseExtMessage({ ...base, profile_env: {} })).toEqual({ ...base, profile_env: {} });
      expect(parseExtMessage(base)).toEqual(base);
    });

    it('refuses the whole start when any account variable is not allowed or has a bad value', () => {
      const bad: unknown[] = [
        { PATH: '/tmp/evil' },
        { LD_PRELOAD: '/tmp/x.dylib' },
        { PALINURUS_TOKEN: 'x' },
        { TMPDIR: '/Users/me/tmp' },
        { CODEX_HOME: '/Users/me/ok', PATH: '/x' },
        { CODEX_HOME: 'relative/dir' },
        { CODEX_HOME: '/Users/me/../../etc' },
        { CODEX_HOME: '/Users/me/a\0b' },
        { CODEX_HOME: 7 },
        { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true' },
        [['CODEX_HOME', '/Users/me/x']],
        'CODEX_HOME=/Users/me/x',
        null,
      ];
      for (const profile_env of bad) expect(parseExtMessage({ ...base, profile_env })).toBeNull();
    });

    it('passes the saved accounts\' folders and refuses a bad list', () => {
      const account_folders = ['/Users/me/.agy-second', '/Users/me/codex-work'];
      expect(parseExtMessage({ ...base, account_folders })).toEqual({ ...base, account_folders });
      expect(parseExtMessage({ ...base, account_folders: [] })).toEqual({ ...base, account_folders: [] });
      const many = Array.from({ length: MAX_ACCOUNT_FOLDERS }, (_, i) => `/Users/me/.a${i}`);
      expect(parseExtMessage({ ...base, account_folders: many })).toEqual({ ...base, account_folders: many });
      const bad: unknown[] = [
        [...many, '/Users/me/.one-more'],
        ['relative/dir'],
        ['/Users/me/../etc'],
        ['/Users/me/a\u2028b'],
        ['/Users/me/a\0b'],
        [7],
        '/Users/me/.agy-second',
        { 0: '/Users/me/x' },
        null,
      ];
      for (const account_folders of bad) expect(parseExtMessage({ ...base, account_folders })).toBeNull();
    });

    it('refuses an effort that no CLI takes', () => {
      for (const effort of ['extreme', 'HIGH', '', 7, null, 'high; rm']) {
        expect(parseExtMessage({ ...base, effort })).toBeNull();
      }
      for (const effort of EFFORT_LEVELS) expect(parseExtMessage({ ...base, effort })).toEqual({ ...base, effort });
    });

    it('lists the depths each CLI takes, as the helper does', () => {
      expect(effortAllowed('codex', 'minimal')).toBe(true);
      expect(effortAllowed('codex', 'max')).toBe(false);
      expect(effortAllowed('claude', 'max')).toBe(true);
      expect(effortAllowed('claude', 'none')).toBe(false);
      expect(effortAllowed('agy', 'none')).toBe(true);
      expect(effortAllowed('opencode', 'high')).toBe(false);
      expect(effortAllowed('unknown', 'low')).toBe(false);
      expect(AGENT_EFFORT_LEVELS.codex).toEqual(['minimal', 'low', 'medium', 'high', 'xhigh']);
    });
  });

  describe('folder protection fields', () => {
    const base = { type: 'start', workspace_id: 'w1', agent: 'claude', cols: 80, rows: 24, mcp: { port: 18741, token: 'tok' } };
    const rights = { folders: [{ path: '/Users/me/storefront', access: 'rw' }, { path: '/Users/me/사진', access: 'off' }], internet: true };

    it('passes validated rights and the one-time confirm through on start', () => {
      expect(parseExtMessage({ ...base, rights, confirm_unprotected: true })).toEqual({ ...base, rights, confirm_unprotected: true });
      expect(parseExtMessage({ ...base, confirm_unprotected: false })).toEqual(base);
      expect(parseExtMessage({ ...base, rights, confirm_partial: true })).toEqual({ ...base, rights, confirm_partial: true });
      expect(parseExtMessage({ ...base, confirm_partial: 'yes' })).toEqual(base);
    });

    it('rejects start messages with malformed rights', () => {
      const folder = (path: unknown, access: unknown) => ({ ...base, rights: { folders: [{ path, access }], internet: false } });
      const bad: unknown[] = [
        folder('relative/dir', 'rw'),
        folder('/a\0b', 'rw'),
        folder('/a', 'write'),
        folder('/' + 'a'.repeat(1024), 'ro'),
        { ...base, rights: { folders: [], internet: 'yes' } },
        { ...base, rights: { folders: Array.from({ length: 65 }, () => ({ path: '/a', access: 'ro' })), internet: false } },
      ];
      for (const item of bad) expect(parseExtMessage(item)).toBeNull();
    });

    it('keeps a valid protection status on started and error, and drops only a bad one', () => {
      const protection = { status: 'orange', reasons: ['이 CLI의 폴더 보호는 아직 적용되지 않았습니다'], needs_confirm: false };
      const started = { type: 'started', session_id: 's1', workspace_id: 'w1', agent: 'codex', protection };
      expect(parseHelperMessage(started)).toEqual(started);
      const { protection: _dropped, ...bare } = started;
      expect(parseHelperMessage({ ...started, protection: { ...protection, status: 'blue' } })).toEqual(bare);
      expect(parseHelperMessage({ ...started, protection: { ...protection, reasons: Array(17).fill('x') } })).toEqual(bare);
      const red = { status: 'red', reasons: ['‘gone’ 폴더를 찾을 수 없습니다.'], needs_confirm: true };
      expect(parseHelperMessage({ type: 'error', code: 'protection_failed', message: 'x', protection: red })).toEqual({
        type: 'error', code: 'protection_failed', message: 'x', protection: red,
      });
      expect(parseHelperMessage({ type: 'error', message: 'x', protection: { status: 'red' } })).toEqual({ type: 'error', message: 'x' });
    });
  });

  it('rejects malformed extension messages and out-of-range dimensions/ports', () => {
    const bad: unknown[] = [
      null,
      { type: 'exec', command: 'rm -rf /' },
      { type: 'add_workspace', mode: 'admin', name: 'x' },
      { type: 'init_workspace', workspace_id: 'w1', tools: [null] },
      { type: 'init_workspace', workspace_id: 'w1', tools: [{ name: '', category: 'read' }] },
      { type: 'init_workspace', workspace_id: 'w1', tools: [{ name: 'invalid name' }] },
      { type: 'init_workspace', workspace_id: 'w1', tools: [{ name: 'x', category: 1 }] },
      { type: 'start', workspace_id: 'w1', agent: 'claude', cols: 0, rows: 24, mcp: { port: 18741, token: 'tok' } },
      { type: 'start', workspace_id: 'w1', agent: 'claude', cols: 80, rows: 24, mcp: { port: 70000, token: 'tok' } },
      { type: 'start', workspace_id: 'w1', agent: 'claude', cols: 80, rows: 24, mcp: { port: 18741, token: '' } },
      { type: 'resize', session_id: 's1', cols: -5, rows: 24 },
      { type: 'stop', session_id: '' },
    ];

    for (const item of bad) {
      expect(parseExtMessage(item)).toBeNull();
    }
  });

  it('keeps uncategorized init_workspace tools so the helper can default them to ask', () => {
    const parsed = parseExtMessage({
      type: 'init_workspace',
      workspace_id: 'w1',
      tools: [
        { name: 'get_page', category: 'read' },
        { name: 'future_uncategorized_tool', category: '' },
        { name: 'future_tool_without_category' },
        { name: 'future_tool_with_unknown_category', category: 'unknown' },
      ],
    });
    expect(parsed).toEqual({
      type: 'init_workspace',
      workspace_id: 'w1',
      tools: [
        { name: 'get_page', category: 'read' },
        { name: 'future_uncategorized_tool', category: '' },
        { name: 'future_tool_without_category', category: '' },
        { name: 'future_tool_with_unknown_category', category: '' },
      ],
    });
  });
});

describe('parsePanelMessage (Panel <-> SW port)', () => {
  it('validates control and helper wrapper messages', () => {
    expect(parsePanelMessage({ kind: 'connect' })).toEqual({ kind: 'connect' });
    expect(parsePanelMessage({ kind: 'disconnect' })).toEqual({ kind: 'disconnect' });
    expect(parsePanelMessage({ kind: 'status' })).toEqual({ kind: 'status' });
    expect(parsePanelMessage({ kind: 'helper', message: { type: 'list_workspaces' } })).toEqual({
      kind: 'helper',
      message: { type: 'list_workspaces' },
    });
    expect(parsePanelMessage({ kind: 'helper', message: { type: 'bogus' } })).toBeNull();
    expect(parsePanelMessage({ kind: 'other' })).toBeNull();
  });

  it('accepts the account a panel reports for a session, and nothing else shaped like it', () => {
    expect(parsePanelMessage({ kind: 'session_account', session_id: 's1', account_id: 'default:codex' })).toEqual({ kind: 'session_account', session_id: 's1', account_id: 'default:codex' });
    expect(parsePanelMessage({ kind: 'session_account', session_id: 's1', account_id: 'codex-2_b' })).not.toBeNull();
    for (const bad of [
      { session_id: '', account_id: 'a' },
      { session_id: 's1', account_id: '' },
      { session_id: 's1', account_id: 'a b' },
      { session_id: 's1', account_id: '/etc' },
      { session_id: 's1', account_id: 'x'.repeat(65) },
      { session_id: 7, account_id: 'a' },
    ]) expect(parsePanelMessage({ kind: 'session_account', ...bad })).toBeNull();
  });
});

describe('fromExtensionPage', () => {
  const id = 'miecandkblgfibcpkblefnkpolennldb';

  it('accepts the side panel and other pages of this extension', () => {
    expect(fromExtensionPage({ id, url: `chrome-extension://${id}/sidepanel.html` }, id)).toBe(true);
  });

  it('refuses a content script, another extension and a sender with no address', () => {
    expect(fromExtensionPage({ id, url: 'https://example.com/page' }, id)).toBe(false);
    expect(fromExtensionPage({ id, url: `https://example.com/chrome-extension://${id}/` }, id)).toBe(false);
    expect(fromExtensionPage({ id: 'a'.repeat(32), url: `chrome-extension://${'a'.repeat(32)}/x.html` }, id)).toBe(false);
    expect(fromExtensionPage({ id }, id)).toBe(false);
    expect(fromExtensionPage(undefined, id)).toBe(false);
  });
});

describe('pick_folder', () => {
  describe('outgoing message', () => {
    it('keeps a request id and a known kind and nothing else', () => {
      expect(parseExtMessage({ type: 'pick_folder' })).toEqual({ type: 'pick_folder' });
      expect(parseExtMessage({ type: 'pick_folder', request_id: 'r-1', kind: 'project', prompt: 'x', path: '/etc' })).toEqual({
        type: 'pick_folder',
        request_id: 'r-1',
        kind: 'project',
      });
      expect(parseExtMessage({ type: 'pick_folder', kind: 'folder' })).toEqual({ type: 'pick_folder', kind: 'folder' });
    });

    it('rejects a bad request id or kind', () => {
      const bad: unknown[] = [
        { type: 'pick_folder', request_id: '' },
        { type: 'pick_folder', request_id: 7 },
        { type: 'pick_folder', request_id: 'has space' },
        { type: 'pick_folder', request_id: 'new\nline' },
        { type: 'pick_folder', request_id: 'é' },
        { type: 'pick_folder', request_id: 'a'.repeat(129) },
        { type: 'pick_folder', kind: 'Choose a folder' },
        { type: 'pick_folder', kind: 3 },
      ];
      for (const item of bad) expect(parseExtMessage(item)).toBeNull();
      expect(parseExtMessage({ type: 'pick_folder', request_id: 'a'.repeat(128) })).not.toBeNull();
    });

    it('passes through a panel message and its relay', () => {
      expect(parsePanelMessage({ kind: 'helper', message: { type: 'pick_folder', request_id: 'r' } })).toEqual({
        kind: 'helper',
        message: { type: 'pick_folder', request_id: 'r' },
      });
    });
  });

  describe('folder_picked', () => {
    it('accepts a path with its name, with or without a request id, and drops extra fields', () => {
      expect(parseHelperMessage({ type: 'folder_picked', request_id: 'r1', path: '/Users/me/Work', name: 'Work' })).toEqual({
        type: 'folder_picked',
        request_id: 'r1',
        path: '/Users/me/Work',
        name: 'Work',
      });
      expect(parseHelperMessage({ type: 'folder_picked', path: '/Users/me/내 폴더', name: '내 폴더', extra: 1 })).toEqual({
        type: 'folder_picked',
        path: '/Users/me/내 폴더',
        name: '내 폴더',
      });
      expect(parseHelperMessage({ type: 'folder_picked', path: '/tmp', name: 'tmp' })).not.toBeNull();
    });

    it('accepts a path of exactly 1024 bytes and refuses 1025', () => {
      const name = 'a'.repeat(1024 - '/x/'.length);
      expect(parseHelperMessage({ type: 'folder_picked', path: `/x/${name}`, name })).not.toBeNull();
      const long = `${name}a`;
      expect(parseHelperMessage({ type: 'folder_picked', path: `/x/${long}`, name: long })).toBeNull();
    });

    it('counts bytes, not characters, for the cap', () => {
      const name = '한'.repeat(342); // 1026 bytes, yet only 342 characters
      expect(parseHelperMessage({ type: 'folder_picked', path: `/${name}`, name })).toBeNull();
      const fits = '한'.repeat(300);
      expect(parseHelperMessage({ type: 'folder_picked', path: `/${fits}`, name: fits })).not.toBeNull();
    });

    it('refuses malformed replies', () => {
      const ok = { type: 'folder_picked', path: '/Users/me/Work', name: 'Work' };
      const bad: unknown[] = [
        { ...ok, path: undefined },
        { ...ok, name: undefined },
        { ...ok, path: 7 },
        { ...ok, path: '' },
        { ...ok, path: '/', name: '' },
        { ...ok, path: 'Users/me/Work' },
        { ...ok, path: './Work', name: 'Work' },
        { ...ok, path: '~/Work', name: 'Work' },
        { ...ok, path: '/Users/me/Work/', name: 'Work' },
        { ...ok, path: '/Users/me/Work/', name: '' },
        { ...ok, path: '/Users//Work', name: 'Work' },
        { ...ok, path: '/Users/me/../Work', name: 'Work' },
        { ...ok, path: '/Users/me/Work/..', name: '..' },
        { ...ok, path: '/Users/me/./Work', name: 'Work' },
        { ...ok, path: '/Users/me/Wo\u0000rk', name: 'Wo\u0000rk' },
        { ...ok, path: '/Users/me/Wo\nrk', name: 'Wo\nrk' },
        { ...ok, path: '/Users/me/Wo\u001brk', name: 'Wo\u001brk' },
        { ...ok, path: '/Users/me/Wo\u007frk', name: 'Wo\u007frk' },
        { ...ok, path: '/Users/me/Wo\u0085rk', name: 'Wo\u0085rk' },
        { ...ok, path: '/Users/me/gpj\u202Etxt', name: 'gpj\u202Etxt' },
        { ...ok, path: '/Users/me/a\u200Bb', name: 'a\u200Bb' },
        { ...ok, path: '/Users/me/a\u200Db', name: 'a\u200Db' },
        { ...ok, path: '/Users/\uFEFFme/Work', name: 'Work' },
        { ...ok, path: '/Users/me/a\u00ADb', name: 'a\u00ADb' },
        { ...ok, path: '/Users/me/a\u2028b', name: 'a\u2028b' },
        { ...ok, path: '/Users/me/a\u2029b', name: 'a\u2029b' },
        { ...ok, name: 'Other' },
        { ...ok, name: 'me/Work' },
        { ...ok, name: '/Users/me/Work' },
        { ...ok, name: '' },
        { ...ok, name: 'work' },
        { ...ok, request_id: '' },
        { ...ok, request_id: 'bad id' },
        { ...ok, request_id: 5 },
      ];
      for (const item of bad) expect(parseHelperMessage(item)).toBeNull();
    });

    it('isPickedPath is the same check for callers that hold a path', () => {
      expect(isPickedPath('/Users/me')).toBe(true);
      expect(isPickedPath('/')).toBe(false);
      expect(isPickedPath('/a/../b')).toBe(false);
      expect(isPickedPath(undefined)).toBe(false);
    });
  });

  describe('folder_pick_cancelled', () => {
    it('accepts it with or without a request id', () => {
      expect(parseHelperMessage({ type: 'folder_pick_cancelled' })).toEqual({ type: 'folder_pick_cancelled' });
      expect(parseHelperMessage({ type: 'folder_pick_cancelled', request_id: 'r1', path: '/x' })).toEqual({
        type: 'folder_pick_cancelled',
        request_id: 'r1',
      });
    });

    it('refuses a bad request id', () => {
      expect(parseHelperMessage({ type: 'folder_pick_cancelled', request_id: '' })).toBeNull();
      expect(parseHelperMessage({ type: 'folder_pick_cancelled', request_id: 1 })).toBeNull();
      expect(parseHelperMessage({ type: 'folder_pick_cancelled', request_id: 'a'.repeat(129) })).toBeNull();
    });
  });

  describe('error answers', () => {
    it('keeps the request id and the Korean reason', () => {
      expect(
        parseHelperMessage({
          type: 'error',
          code: 'folder_not_allowed',
          message: 'This folder cannot be used.',
          request_id: 'r1',
          reason: '홈 폴더 전체는 범위가 너무 넓어 고를 수 없습니다.',
        }),
      ).toEqual({
        type: 'error',
        code: 'folder_not_allowed',
        message: 'This folder cannot be used.',
        request_id: 'r1',
        reason: '홈 폴더 전체는 범위가 너무 넓어 고를 수 없습니다.',
      });
      expect(parseHelperMessage({ type: 'error', code: 'pick_in_progress', message: 'x', request_id: 'r2' })).toEqual({
        type: 'error',
        code: 'pick_in_progress',
        message: 'x',
        request_id: 'r2',
      });
    });

    it('refuses a bad request id and drops only a bad reason', () => {
      expect(parseHelperMessage({ type: 'error', message: 'x', request_id: '' })).toBeNull();
      expect(parseHelperMessage({ type: 'error', message: 'x', request_id: 'a b' })).toBeNull();
      for (const reason of ['', 'a'.repeat(501), 'line\nbreak', 'bidi\u202Eflip', 7]) {
        expect(parseHelperMessage({ type: 'error', code: 'folder_not_allowed', message: 'x', reason })).toEqual({
          type: 'error',
          code: 'folder_not_allowed',
          message: 'x',
        });
      }
    });
  });
});

describe('attach_image and remove_image', () => {
  const good = { type: 'attach_image', session_id: 's1', request_id: 'r-1', mime: 'image/png', data_base64: 'iVBORw==' };

  it('keeps the known fields and nothing else', () => {
    expect(parseExtMessage({ ...good, path: '/etc/passwd', dir: '/tmp' })).toEqual(good);
    for (const mime of ['image/jpeg', 'image/webp', 'image/gif']) {
      expect(parseExtMessage({ ...good, mime })).toEqual({ ...good, mime });
    }
  });

  it('refuses a bad session, request id, type or base64', () => {
    const bad: unknown[] = [
      { ...good, session_id: '' },
      { ...good, session_id: 7 },
      { ...good, request_id: undefined },
      { ...good, request_id: '' },
      { ...good, request_id: 'has space' },
      { ...good, request_id: 'x'.repeat(129) },
      { ...good, mime: 'image/svg+xml' },
      { ...good, mime: 'image/PNG' },
      { ...good, mime: undefined },
      { ...good, data_base64: '' },
      { ...good, data_base64: 'abc' },
      { ...good, data_base64: 'ab=c' },
      { ...good, data_base64: 'a b=' },
      { ...good, data_base64: 'data:image/png;base64,iVBORw==' },
      { ...good, data_base64: 12 },
    ];
    for (const message of bad) expect(parseExtMessage(message), JSON.stringify(message)).toBeNull();
  });

  it('caps the base64 text at the helper\'s limit', () => {
    expect(MAX_ATTACH_BASE64_LENGTH).toBe(13981016);
    expect(parseExtMessage({ ...good, data_base64: 'A'.repeat(MAX_ATTACH_BASE64_LENGTH) })).not.toBeNull();
    expect(parseExtMessage({ ...good, data_base64: 'A'.repeat(MAX_ATTACH_BASE64_LENGTH + 4) })).toBeNull();
  });

  it('accepts a panel message carrying a photo', () => {
    expect(parsePanelMessage({ kind: 'helper', message: good })).toEqual({ kind: 'helper', message: good });
    expect(parsePanelMessage({ kind: 'helper', message: { ...good, mime: 'text/html' } })).toBeNull();
  });

  it('parses remove_image with an absolute canonical path only', () => {
    const ok = { type: 'remove_image', session_id: 's1', request_id: 'rm-1', path: '/private/var/t/photo-1.png' };
    expect(parseExtMessage({ ...ok, extra: 1 })).toEqual(ok);
    for (const path of ['', 'photo.png', '/a/../b', '/a//b', '/a/b/', '/a/\nb', '/a/\u202eb', 7, undefined]) {
      expect(parseExtMessage({ ...ok, path }), String(path)).toBeNull();
    }
    expect(parseExtMessage({ ...ok, session_id: '' })).toBeNull();
    for (const request_id of [undefined, '', 'a b', 7]) expect(parseExtMessage({ ...ok, request_id }), String(request_id)).toBeNull();
  });
});

describe('image_attached', () => {
  const ok = { type: 'image_attached', request_id: 'r-1', path: '/private/var/t/photo-0123.png' };

  it('keeps only the request id and the path', () => {
    expect(parseHelperMessage({ ...ok, session_id: 's1', extra: 1 })).toEqual(ok);
  });

  it('needs a request id and a canonical absolute path', () => {
    const bad: unknown[] = [
      { ...ok, request_id: undefined },
      { ...ok, request_id: '' },
      { ...ok, request_id: 'a b' },
      { ...ok, path: undefined },
      { ...ok, path: 'photo.png' },
      { ...ok, path: '/a/../photo.png' },
      { ...ok, path: '/a/b\nc.png' },
      { ...ok, path: '/' + 'a'.repeat(1100) },
    ];
    for (const message of bad) expect(parseHelperMessage(message), JSON.stringify(message)).toBeNull();
  });
});

describe('limits', () => {
  const ok = {
    type: 'limits',
    session_id: 's1',
    windows: [
      { window: '5h', used_percent: 12.5, resets_at_ms: 1797522692000 },
      { window: 'weekly', used_percent: 0 },
    ],
  };

  it('keeps windows and drops unknown fields', () => {
    const noisy = { ...ok, plan: 'pro', windows: ok.windows.map((w) => ({ ...w, account: 'me@example.com' })) };
    expect(parseHelperMessage(noisy)).toEqual(ok);
  });

  it('accepts an empty list, which clears the limits', () => {
    expect(parseHelperMessage({ type: 'limits', session_id: 's1', windows: [] })).toEqual({ type: 'limits', session_id: 's1', windows: [] });
  });

  it('refuses a bad session id, list or window', () => {
    const w = ok.windows[0];
    const bad: unknown[] = [
      { ...ok, session_id: '' },
      { ...ok, session_id: undefined },
      { ...ok, windows: undefined },
      { ...ok, windows: 'x' },
      { ...ok, windows: Array.from({ length: 9 }, (_, i) => ({ window: `${i + 1}h`, used_percent: 1 })) },
      { ...ok, windows: [w, w] },
      { ...ok, windows: [null] },
      { ...ok, windows: [{ ...w, window: '' }] },
      { ...ok, windows: [{ ...w, window: '5 h' }] },
      { ...ok, windows: [{ ...w, window: '<b>' }] },
      { ...ok, windows: [{ ...w, window: 'x'.repeat(13) }] },
      { ...ok, windows: [{ ...w, used_percent: -1 }] },
      { ...ok, windows: [{ ...w, used_percent: 101 }] },
      { ...ok, windows: [{ ...w, used_percent: Number.NaN }] },
      { ...ok, windows: [{ ...w, used_percent: '12' }] },
      { ...ok, windows: [{ ...w, used_percent: undefined }] },
      { ...ok, windows: [{ ...w, resets_at_ms: 0 }] },
      { ...ok, windows: [{ ...w, resets_at_ms: 1.5 }] },
      { ...ok, windows: [{ ...w, resets_at_ms: -5 }] },
      { ...ok, windows: [{ ...w, resets_at_ms: 32503680000001 }] },
      { ...ok, windows: [{ ...w, resets_at_ms: '1797522692000' }] },
      { ...ok, windows: [{ ...w, resets_at_ms: null }] },
    ];
    for (const message of bad) expect(parseHelperMessage(message), JSON.stringify(message)).toBeNull();
  });

  it('takes the boundary values', () => {
    const edge = { type: 'limits', session_id: 's1', windows: [{ window: '5h', used_percent: 100, resets_at_ms: 32503680000000 }, { window: 'weekly', used_percent: 0 }] };
    expect(parseHelperMessage(edge)).toEqual(edge);
  });
});

describe('error answers to attach_image', () => {
  it('keeps the request id and the Korean reason', () => {
    const msg = { type: 'error', code: 'too_large', message: 'x', session_id: 's1', request_id: 'r-1', reason: '사진 한 장은 10 MB까지 붙일 수 있습니다.' };
    expect(parseHelperMessage(msg)).toEqual(msg);
  });
});

describe('image_removed', () => {
  it('keeps only the request id', () => {
    expect(parseHelperMessage({ type: 'image_removed', request_id: 'rm-1', path: '/x' })).toEqual({ type: 'image_removed', request_id: 'rm-1' });
    for (const request_id of [undefined, '', 'a b', 7]) expect(parseHelperMessage({ type: 'image_removed', request_id })).toBeNull();
  });
});

describe('check_folders', () => {
  it('sends request id and paths and nothing else, and refuses a bad request', () => {
    expect(parseExtMessage({ type: 'check_folders', request_id: 'chk-1', paths: ['/Users/me/a'], x: 1 })).toEqual({
      type: 'check_folders', request_id: 'chk-1', paths: ['/Users/me/a'],
    });
    expect(parseExtMessage({ type: 'check_folders', request_id: 'chk-1', paths: [] })).not.toBeNull();
    const many = Array.from({ length: 33 }, (_, i) => `/Users/me/f${i}`);
    const bad: unknown[] = [
      { type: 'check_folders', paths: ['/a'] },
      { type: 'check_folders', request_id: 'has space', paths: ['/a'] },
      { type: 'check_folders', request_id: 'r' },
      { type: 'check_folders', request_id: 'r', paths: many },
      { type: 'check_folders', request_id: 'r', paths: ['relative/path'] },
      { type: 'check_folders', request_id: 'r', paths: ['/a/../b'] },
      { type: 'check_folders', request_id: 'r', paths: ['/a\u202eb'] },
      { type: 'check_folders', request_id: 'r', paths: [7] },
    ];
    for (const item of bad) expect(parseExtMessage(item), JSON.stringify(item)).toBeNull();
  });

  it('reads folders_checked strictly', () => {
    const ok = {
      type: 'folders_checked',
      request_id: 'chk-1',
      results: [{ path: '/Users/me/a', state: 'ok', canonical: '/Users/me/a' }, { path: '/Users/me/b', state: 'missing' }, { path: '/Users/me/c', state: 'moved', canonical: '/Users/me/d' }],
    };
    expect(parseHelperMessage({ ...ok, extra: 1 })).toEqual(ok);
    const bad: unknown[] = [
      { ...ok, request_id: undefined },
      { ...ok, results: [{ path: '/Users/me/a', state: 'gone' }] },
      { ...ok, results: [{ path: 'relative', state: 'ok' }] },
      { ...ok, results: [{ path: '/Users/me/a', state: 'ok', canonical: 'relative' }] },
      { ...ok, results: Array.from({ length: 33 }, (_, i) => ({ path: `/Users/me/f${i}`, state: 'ok' })) },
      { ...ok, results: 'x' },
    ];
    for (const item of bad) expect(parseHelperMessage(item), JSON.stringify(item)).toBeNull();
  });

  it('keeps the stale folders of a refused start only with their code and whole', () => {
    const refusal = { type: 'error', message: 'x', code: 'protection_failed' };
    expect(parseHelperMessage({ ...refusal, reason_code: 'folders_stale', folders: ['/Users/me/a'] })).toEqual({
      ...refusal, reason_code: 'folders_stale', folders: ['/Users/me/a'],
    });
    expect(parseHelperMessage({ ...refusal, reason_code: 'other', folders: ['/Users/me/a'] })).toEqual(refusal);
    expect(parseHelperMessage({ ...refusal, reason_code: 'folders_stale', folders: ['/Users/me/a', 'relative'] })).toEqual(refusal);
    expect(parseHelperMessage({ ...refusal, reason_code: 'folders_stale' })).toEqual(refusal);
  });
});
