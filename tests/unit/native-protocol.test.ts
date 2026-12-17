import { describe, expect, it } from 'vitest';
import {
  fromExtensionPage,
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
