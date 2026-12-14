import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DetectedAgent, PanelToSwMessage, SwToPanelMessage } from '../../src/lib/native/protocol';
import {
  TerminalClient,
  decodeBase64Bytes,
  filterAgentsForWorkspace,
  isMacPlatform,
} from '../../src/sidepanel/terminal';

interface FakePort {
  name: string;
  posted: PanelToSwMessage[];
  disconnected: boolean;
  postMessage: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  onMessage: { addListener: (fn: (msg: SwToPanelMessage) => void) => void; removeListener: (fn: (msg: SwToPanelMessage) => void) => void };
  onDisconnect: { addListener: (fn: () => void) => void; removeListener: (fn: () => void) => void };
  emit: (msg: SwToPanelMessage) => void;
  emitDisconnect: () => void;
}

function makeFakePort(name = 'terminal'): FakePort {
  const msgListeners = new Set<(msg: SwToPanelMessage) => void>();
  const discListeners = new Set<() => void>();
  const posted: PanelToSwMessage[] = [];
  const port: FakePort = {
    name,
    posted,
    disconnected: false,
    postMessage: vi.fn((msg: PanelToSwMessage) => {
      posted.push(msg);
    }),
    disconnect: vi.fn(() => {
      port.disconnected = true;
    }),
    onMessage: {
      addListener: (fn) => msgListeners.add(fn),
      removeListener: (fn) => msgListeners.delete(fn),
    },
    onDisconnect: {
      addListener: (fn) => discListeners.add(fn),
      removeListener: (fn) => discListeners.delete(fn),
    },
    emit: (msg) => {
      for (const fn of msgListeners) fn(msg);
    },
    emitDisconnect: () => {
      port.disconnected = true;
      for (const fn of discListeners) fn();
    },
  };
  return port;
}

describe('isMacPlatform', () => {
  it('detects macOS from userAgentData, platform, or userAgent', () => {
    expect(isMacPlatform({ userAgentData: { platform: 'macOS' }, platform: 'Linux' })).toBe(true);
    expect(isMacPlatform({ userAgentData: { platform: 'Windows' }, platform: 'MacIntel' })).toBe(false);
    expect(isMacPlatform({ platform: 'MacIntel' })).toBe(true);
    expect(isMacPlatform({ platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0)' })).toBe(false);
    expect(isMacPlatform({ platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' })).toBe(false);
    expect(isMacPlatform({ platform: '', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' })).toBe(true);
  });
});

describe('decodeBase64Bytes', () => {
  it('decodes ASCII and multi-byte UTF-8 payloads cleanly', () => {
    const decoder = new TextDecoder();
    expect(decoder.decode(decodeBase64Bytes(''))).toBe('');
    expect(decoder.decode(decodeBase64Bytes('aGVsbG8='))).toBe('hello');
    // UTF-8 for "안녕"
    const koB64 = Buffer.from('안녕', 'utf8').toString('base64');
    expect(decoder.decode(decodeBase64Bytes(koB64))).toBe('안녕');
  });
});

describe('filterAgentsForWorkspace', () => {
  const agents: DetectedAgent[] = [
    { id: 'claude', name: 'Claude Code', version: '1.0.0', tier: 'full' },
    { id: 'codex', name: 'Codex', version: '0.2.0', tier: 'experimental' },
    { id: 'agy', name: 'agy', version: '0.1.0', tier: 'experimental', modes: ['developer'] },
    { id: 'dev-only-full', name: 'DevFull', tier: 'full', modes: ['developer'] },
  ];

  it('hides experimental agents and developer-only agents in assistant mode', () => {
    expect(filterAgentsForWorkspace(agents, 'assistant').map((a) => a.id)).toEqual(['claude']);
  });

  it('allows full and experimental agents in developer mode', () => {
    expect(filterAgentsForWorkspace(agents, 'developer').map((a) => a.id)).toEqual([
      'claude',
      'codex',
      'agy',
      'dev-only-full',
    ]);
  });
});

describe('TerminalClient', () => {
  let port: FakePort;
  let hasPermission: ReturnType<typeof vi.fn<() => Promise<boolean>>>;

  beforeEach(() => {
    port = makeFakePort('terminal');
    hasPermission = vi.fn(async () => true);
  });

  it('auto-connects when enabled and permission is granted, then lists workspaces on hello', async () => {
    const client = new TerminalClient({
      connectPort: () => port as unknown as chrome.runtime.Port,
      hasPermission,
      autoConnect: true,
    });
    client.attach();

    port.emit({ kind: 'status', state: 'disconnected', session: null });
    await vi.waitFor(() => {
      expect(port.posted).toContainEqual({ kind: 'connect' });
    });

    port.emit({
      kind: 'helper',
      message: {
        type: 'hello',
        version: '0.1.3',
        os: 'darwin',
        agents: [{ id: 'claude', name: 'Claude Code', version: '1.2.3', tier: 'full' }],
      },
    });
    expect(port.posted).toContainEqual({ kind: 'helper', message: { type: 'list_workspaces' } });
    expect(client.getSnapshot().hello?.version).toBe('0.1.3');
    client.dispose();
  });

  it('requests replay when attaching to an already running session and delivers buffered output to subscriber', () => {
    const client = new TerminalClient({
      connectPort: () => port as unknown as chrome.runtime.Port,
      hasPermission,
      autoConnect: false,
    });
    client.attach();

    port.emit({
      kind: 'status',
      state: 'connected',
      hello: {
        type: 'hello',
        version: '0.1.3',
        os: 'darwin',
        agents: [{ id: 'claude', tier: 'full' }],
        session: { session_id: 's1', workspace_id: 'w1', agent: 'claude', activity: 'idle' },
      },
      session: { session_id: 's1', workspace_id: 'w1', agent: 'claude', activity: 'idle' },
    });

    expect(port.posted).toContainEqual({ kind: 'helper', message: { type: 'replay', session_id: 's1' } });
    expect(client.getSnapshot().activity).toBe('idle');

    // Replay arrives before output subscriber attaches -> buffered and flushed on subscribe
    port.emit({ kind: 'helper', message: { type: 'replay', session_id: 's1', data: 'aGVsbG8=', seq: 0, done: true } });
    const received: Array<{ text: string; source: 'event' | 'replay' }> = [];
    const decoder = new TextDecoder();
    client.subscribeOutput((bytes, source) => {
      received.push({ text: decoder.decode(bytes), source });
    });
    expect(received).toEqual([{ text: 'hello', source: 'replay' }]);

    // Live event pty_output streams immediately
    port.emit({ kind: 'helper', message: { type: 'event', session_id: 's1', event: 'pty_output', data: 'd29ybGQ=' } });
    expect(received).toEqual([
      { text: 'hello', source: 'replay' },
      { text: 'world', source: 'event' },
    ]);
    client.dispose();
  });

  it('tracks session lifecycle, input, resize, task_changed, activity, stop, and exit', () => {
    const client = new TerminalClient({
      connectPort: () => port as unknown as chrome.runtime.Port,
      hasPermission,
      autoConnect: false,
    });
    client.attach();

    port.emit({
      kind: 'helper',
      message: {
        type: 'workspaces',
        workspaces: [{ workspace_id: 'w1', mode: 'developer', name: 'Project', last_used: '2026-12-14T00:00:00Z' }],
        done: true,
      },
    });
    client.startSession({
      workspace_id: 'w1',
      agent: 'claude',
      cols: 80,
      rows: 24,
      mcp: { port: 18741, token: 'tok-1234567890123456' },
    });
    expect(port.posted[0]).toEqual({
      kind: 'helper',
      message: {
        type: 'start',
        workspace_id: 'w1',
        agent: 'claude',
        cols: 80,
        rows: 24,
        mcp: { port: 18741, token: 'tok-1234567890123456' },
      },
    });

    port.emit({ kind: 'helper', message: { type: 'started', session_id: 's2', workspace_id: 'w1', agent: 'claude' } });
    expect(client.getSnapshot().session?.session_id).toBe('s2');
    expect(client.getSnapshot().activity).toBe('busy');

    client.auditPersonal({ action: 'fill_personal', field_id: 'test-id', site: 'https://example.com' });
    expect(port.posted).toContainEqual({ kind: 'audit', event: {
      type: 'audit', action: 'fill_personal', session_id: 's2', workspace_id: 'w1',
      details: { field_id: 'test-id', site: 'https://example.com' },
    } });
    client.sendInput('ls -la\r');
    client.sendResize(100, 30);
    expect(port.posted).toContainEqual({ kind: 'helper', message: { type: 'input', session_id: 's2', data: 'ls -la\r' } });
    expect(port.posted).toContainEqual({ kind: 'helper', message: { type: 'resize', session_id: 's2', cols: 100, rows: 30 } });

    port.emit({
      kind: 'helper',
      message: { type: 'task_changed', session_id: 's2', task_id: 't1', title: '전입신고', status: 'running' },
    });
    expect(client.getSnapshot().task).toEqual({ task_id: 't1', title: '전입신고', status: 'running' });

    port.emit({ kind: 'helper', message: { type: 'activity', session_id: 's2', state: 'idle' } });
    expect(client.getSnapshot().activity).toBe('idle');

    client.stopSession();
    expect(port.posted).toContainEqual({ kind: 'helper', message: { type: 'stop', session_id: 's2' } });

    port.emit({ kind: 'helper', message: { type: 'exit', session_id: 's2', code: 0 } });
    expect(client.getSnapshot().session).toBeNull();
    expect(client.getSnapshot().exited).toEqual({
      session_id: 's2',
      workspace_id: 'w1',
      agent: 'claude',
      code: 0,
      task_id: 't1',
    });
    client.dispose();
  });

  it('merges paginated workspaces messages until done and records added workspace_id', () => {
    const client = new TerminalClient({
      connectPort: () => port as unknown as chrome.runtime.Port,
      hasPermission,
      autoConnect: false,
    });
    client.attach();

    port.emit({
      kind: 'helper',
      message: {
        type: 'workspaces',
        workspaces: [{ workspace_id: 'w1', mode: 'assistant', name: 'Home', last_used: '2026-12-14T00:00:00Z' }],
        seq: 0,
        done: false,
      },
    });
    // Not committed until done: true
    expect(client.getSnapshot().workspacesLoaded).toBe(false);
    expect(client.getSnapshot().workspaces).toEqual([]);

    port.emit({
      kind: 'helper',
      message: {
        type: 'workspaces',
        workspaces: [{ workspace_id: 'w2', mode: 'developer', name: 'Repo', last_used: '2026-12-14T01:00:00Z' }],
        workspace_id: 'w2',
        seq: 1,
        done: true,
      },
    });
    expect(client.getSnapshot().workspacesLoaded).toBe(true);
    expect(client.getSnapshot().workspaces.map((w) => w.workspace_id)).toEqual(['w1', 'w2']);
    expect(client.getSnapshot().lastAddedWorkspaceId).toBe('w2');
    client.dispose();
  });

  it('records version_mismatch errors as a non-fatal notice without breaking connection or session flow', () => {
    const client = new TerminalClient({
      connectPort: () => port as unknown as chrome.runtime.Port,
      hasPermission,
      autoConnect: false,
    });
    client.attach();

    port.emit({
      kind: 'helper',
      message: {
        type: 'hello',
        version: '0.1.3',
        os: 'darwin',
        agents: [{ id: 'claude', name: 'Claude Code', tier: 'full' }],
      },
    });
    port.emit({
      kind: 'helper',
      message: {
        type: 'error',
        code: 'version_mismatch',
        message: 'extension 0.1.2 differs from helper 0.1.3',
      },
    });

    const snap = client.getSnapshot();
    expect(snap.connectionState).toBe('connected');
    expect(snap.hello?.version).toBe('0.1.3');
    expect(snap.versionMismatch).toBe('extension 0.1.2 differs from helper 0.1.3');
    expect(snap.lastError).toBeUndefined();

    // Starting a session still works normally
    client.startSession({
      workspace_id: 'w1',
      agent: 'claude',
      cols: 80,
      rows: 24,
      mcp: { port: 18741, token: 'tok-1234567890123456' },
    });
    expect(port.posted).toContainEqual(
      expect.objectContaining({
        kind: 'helper',
        message: expect.objectContaining({ type: 'start', workspace_id: 'w1', agent: 'claude' }),
      }),
    );
    client.dispose();
  });

  it('tracks browser_waiting and browser_resumed state and clears it on session exit', () => {
    const client = new TerminalClient({
      connectPort: () => port as unknown as chrome.runtime.Port,
      hasPermission,
      autoConnect: false,
    });
    client.attach();

    port.emit({ kind: 'helper', message: { type: 'started', session_id: 's3', workspace_id: 'w1', agent: 'claude' } });
    expect(client.getSnapshot().browserWaiting).toBe(false);

    port.emit({ kind: 'helper', message: { type: 'browser_waiting', session_id: 's3', request_id: 'r1', tool: 'click' } });
    expect(client.getSnapshot().browserWaiting).toBe(true);

    port.emit({ kind: 'helper', message: { type: 'browser_resumed', session_id: 's3', request_id: 'r1', tool: 'click' } });
    expect(client.getSnapshot().browserWaiting).toBe(false);

    port.emit({ kind: 'helper', message: { type: 'browser_waiting', session_id: 's3', request_id: 'r2', tool: 'get_page' } });
    expect(client.getSnapshot().browserWaiting).toBe(true);

    port.emit({ kind: 'helper', message: { type: 'exit', session_id: 's3', code: 0 } });
    expect(client.getSnapshot().browserWaiting).toBe(false);
    client.dispose();
  });

  it('sends classified workspace tools before start and surfaces initialization failures', () => {
    const client = new TerminalClient({
      connectPort: () => port as unknown as chrome.runtime.Port,
      hasPermission,
      autoConnect: false,
    });
    client.attach();

    // Helper announces a newly added assistant workspace and the client starts a session in it.
    port.emit({
      kind: 'helper',
      message: {
        type: 'workspaces',
        workspaces: [{ workspace_id: 'w-assist', mode: 'assistant', name: 'Personal', last_used: '2026-12-14T00:00:00Z' }],
        workspace_id: 'w-assist',
        done: true,
      },
    });
    client.startSession({
      workspace_id: 'w-assist',
      agent: 'claude',
      cols: 80,
      rows: 24,
      mcp: { port: 18741, token: 'tok-1234567890123456' },
    });

    expect(port.posted).toEqual([
      {
        kind: 'helper',
        message: {
          type: 'init_workspace',
          workspace_id: 'w-assist',
          tools: expect.arrayContaining([
            { name: 'get_page', category: 'read' },
            { name: 'click', category: 'action' },
            { name: 'list_requests', category: 'raw' },
            { name: 'evaluate_js', category: 'high_risk' },
            { name: 'task_create', category: 'memory' },
            { name: 'ask_user_info', category: 'ask_user' },
          ]),
        },
      },
      expect.objectContaining({
        kind: 'helper',
        message: expect.objectContaining({ type: 'start', workspace_id: 'w-assist', agent: 'claude' }),
      }),
    ]);

    port.emit({
      kind: 'helper',
      message: { type: 'error', code: 'init_workspace_failed', message: 'Could not initialize the workspace folder.' },
    });
    port.emit({
      kind: 'helper',
      message: { type: 'started', session_id: 's-assist', workspace_id: 'w-assist', agent: 'claude' },
    });
    expect(client.getSnapshot().session?.session_id).toBe('s-assist');
    expect(client.getSnapshot().lastError).toBe('Could not initialize the workspace folder.');
    client.clearError();
    expect(client.getSnapshot().lastError).toBeUndefined();
    client.dispose();
  });
});

describe('TerminalClient audit without a session', () => {
  it('posts the event through the audit queue path without ids when no session runs', () => {
    const port = makeFakePort();
    const client = new TerminalClient({ autoConnect: false, connectPort: () => port as unknown as chrome.runtime.Port });
    client.auditPersonal({ action: 'ask_user_info', labels: ['Phone'] });
    expect(port.posted).toContainEqual({ kind: 'audit', event: { type: 'audit', action: 'ask_user_info', details: { labels: ['Phone'] } } });
    client.dispose();
  });
});
