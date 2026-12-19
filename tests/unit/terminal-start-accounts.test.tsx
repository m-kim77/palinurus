// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Account } from '../../src/lib/accounts';
import { MAX_AGENT_TABS } from '../../src/lib/browser/agent-tabs';
import { setLang } from '../../src/lib/i18n';
import type { RunningSessionInfo } from '../../src/lib/native/protocol';
import { DEFAULT_SETTINGS } from '../../src/lib/settings-store';
import type { Settings } from '../../src/lib/settings';
import type { BridgeState } from '../../src/sidepanel/bridge';
import type { TerminalAdapter } from '../../src/sidepanel/components/TerminalCanvas';
import type { StartRequest } from '../../src/sidepanel/components/TerminalTab';
import type { AgentTabsController } from '../../src/sidepanel/hooks';
import type { OutputListener, TerminalController } from '../../src/sidepanel/terminal';

// Every CLI start carries the folders of all saved accounts, the chosen account's environment and a valid thinking depth (ws4-plan C3, C6).

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { TerminalTab } = await import('../../src/sidepanel/components/TerminalTab');

const adapter = (): TerminalAdapter => ({
  cols: 80, rows: 24, open: vi.fn(), write: vi.fn(), reset: vi.fn(), fit: vi.fn(), focus: vi.fn(),
  onData: vi.fn(() => ({ dispose: vi.fn() })), dispose: vi.fn(),
});
const agentTabs: AgentTabsController = {
  ids: [], count: 0, max: MAX_AGENT_TABS, discardedCount: 0, register: vi.fn(), touch: vi.fn(), unregister: vi.fn(), replace: vi.fn(),
  setRunning: vi.fn(), onRemoved: vi.fn(() => () => {}), onReplaced: vi.fn(() => () => {}),
  cleanup: vi.fn(async () => ({ closed: [], ungrouped: [] })), current: () => ({ ids: [], count: 0, max: MAX_AGENT_TABS, discardedCount: 0 }),
};
const bridge = { enabled: false, status: { state: 'off' }, records: [], recordsFor: () => [], cards: [], port: 18741, clear: vi.fn() } as unknown as BridgeState;

const CODEX2: Account = { id: 'codex2', cli: 'codex', name: 'codex2', env: { CODEX_HOME: '/Users/me/.codex-second' } };
const CLAUDE2: Account = { id: 'claude2', cli: 'claude', name: 'claude2', env: { CLAUDE_CONFIG_DIR: '/Users/me/.claude-second' } };
const AGY2: Account = { id: 'agy2', cli: 'agy', name: 'agy2', env: { HOME: '/Users/me/.agy-second', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' } };

function makeTerminal(sessions: RunningSessionInfo[] = []): TerminalController {
  return {
    connectionState: 'connected',
    hello: {
      type: 'hello', version: '0.1.3', os: 'darwin',
      agents: [
        { id: 'claude', name: 'Claude Code', tier: 'full' },
        { id: 'codex', name: 'Codex', tier: 'experimental' },
        { id: 'opencode', name: 'OpenCode', tier: 'experimental' },
      ],
    },
    workspaces: [{ workspace_id: 'w-dev', mode: 'developer', name: 'palinurus', last_used: '2026-12-14T01:00:00Z' }],
    workspacesLoaded: true, session: null, sessions, endedSessions: [], selectedSessionId: null, activity: null, task: null, exited: null,
    waitingSessionIds: [], limits: {},
    connect: vi.fn(), disconnect: vi.fn(), listWorkspaces: vi.fn(), refreshAgents: vi.fn(), addWorkspace: vi.fn(), openFolder: vi.fn(),
    renameWorkspace: vi.fn(), removeWorkspace: vi.fn(), startSession: vi.fn(), auditPersonal: vi.fn(), audit: vi.fn(), sendInput: vi.fn(),
    sendResize: vi.fn(), requestReplay: vi.fn(), stopSession: vi.fn(), selectSession: vi.fn(), dismissEnded: vi.fn(),
    attachImage: vi.fn(async () => ''), removeImage: vi.fn(async () => {}), subscribeOutput: vi.fn((_fn: OutputListener) => () => {}), clearError: vi.fn(), pickFolder: vi.fn(async () => null), confirmProtection: vi.fn(), dismissProtection: vi.fn(), reportAccount: vi.fn(),
  };
}

function setSelectValue(el: HTMLSelectElement, val: string) {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(el, val);
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('TerminalTab start messages', () => {
  let host: HTMLDivElement;
  let root: Root;
  const q = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const show = (terminal: TerminalController, accounts: Account[], request?: StartRequest, extra: Partial<Settings> = {}) =>
    act(() =>
      root.render(
        <TerminalTab
          active settings={{ ...DEFAULT_SETTINGS, sessionScreen: false, terminal: { enabled: true }, accounts, ...extra }} saveSettings={vi.fn(async () => {})}
          terminal={terminal} bridge={bridge} agentTabs={agentTabs} openSettings={vi.fn()} isMac terminalFactory={adapter}
          startRequest={request} onStartRequestHandled={vi.fn()}
          sessionAccounts={{ accountOf: new Map(terminal.sessions.map((s) => [s.session_id, `default:${s.agent}`])), expectStart: vi.fn() }}
        />,
      ),
    );
  const start = () => act(async () => void q('terminal-start')!.click());

  beforeEach(() => {
    setLang('ko');
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('sends the folders of all saved accounts, whichever account this start is for', async () => {
    const terminal = makeTerminal();
    show(terminal, [CODEX2, CLAUDE2, AGY2]);
    await start();
    const sent = vi.mocked(terminal.startSession).mock.calls[0]![0];
    expect(sent.agent).toBe('claude');
    expect(sent.account_folders.sort()).toEqual(['/Users/me/.agy-second', '/Users/me/.claude-second', '/Users/me/.codex-second']);
    // The CLI's own login: no environment.
    expect(sent.profile_env).toBeUndefined();
  });

  it('resumes an ended session on the account it ran on, even when the panel was closed since', async () => {
    const terminal: TerminalController = {
      ...makeTerminal(),
      exited: { session_id: '', workspace_id: 'w-dev', agent: 'codex', account_id: 'codex2', reason: 'helper_disconnected' },
      endedSessions: [{ session_id: '', workspace_id: 'w-dev', agent: 'codex', account_id: 'codex2' }],
    };
    show(terminal, [CODEX2, CLAUDE2]);
    await act(async () => void q('terminal-resume')!.click());
    const sent = vi.mocked(terminal.startSession).mock.calls[0]![0];
    expect(sent).toMatchObject({ agent: 'codex', resume: true, profile_env: { CODEX_HOME: '/Users/me/.codex-second' } });
    // Every saved account's folder is denied, the resumed account's included.
    expect(sent.account_folders.sort()).toEqual(['/Users/me/.claude-second', '/Users/me/.codex-second']);
  });

  it('resumes on the CLI’s own login when the ended session ran on it', async () => {
    const terminal: TerminalController = {
      ...makeTerminal(),
      exited: { session_id: '', workspace_id: 'w-dev', agent: 'codex', account_id: 'default:codex' },
      endedSessions: [],
    };
    show(terminal, [CODEX2]);
    await act(async () => void q('terminal-resume')!.click());
    expect(vi.mocked(terminal.startSession).mock.calls[0]![0].profile_env).toBeUndefined();
  });

  it('does not resume on an account that was deleted since', async () => {
    const terminal: TerminalController = {
      ...makeTerminal(),
      exited: { session_id: '', workspace_id: 'w-dev', agent: 'codex', account_id: 'gone' },
      endedSessions: [],
    };
    show(terminal, [CODEX2]);
    await act(async () => void q('terminal-resume')!.click());
    expect(terminal.startSession).not.toHaveBeenCalled();
    expect(q('terminal-error')!.textContent).toContain('계정');
  });

  it('sends an empty folder list when there is no saved account', async () => {
    const terminal = makeTerminal();
    show(terminal, []);
    await start();
    expect(vi.mocked(terminal.startSession).mock.calls[0]![0].account_folders).toEqual([]);
  });

  it('builds profile_env from the chosen account, with every override and only keys the CLI honours', async () => {
    const terminal = makeTerminal();
    show(terminal, [CODEX2, CLAUDE2], { cli: 'claude', accountId: 'claude2', nonce: 1 });
    await start();
    const sent = vi.mocked(terminal.startSession).mock.calls[0]![0];
    expect(sent.profile_env).toEqual({ CLAUDE_CONFIG_DIR: '/Users/me/.claude-second' });
    expect(sent.account_folders).toContain('/Users/me/.codex-second');
  });

  it('does not start an account whose overrides its CLI does not honour', async () => {
    const terminal = makeTerminal();
    const odd: Account = { id: 'odd', cli: 'claude', name: 'odd', env: { CLAUDE_CONFIG_DIR: '/Users/me/.c', HOME: '/Users/me/.h' } };
    show(terminal, [odd], { cli: 'claude', accountId: 'odd', nonce: 1 });
    await start();
    expect(terminal.startSession).not.toHaveBeenCalled();
    expect(q('terminal-error')!.textContent).toContain('HOME');
  });

  it('does not start an account whose folder is deeper than a direct child of the home', async () => {
    const terminal = makeTerminal();
    const deep: Account = { id: 'deep', cli: 'codex', name: 'deep', env: { CODEX_HOME: '/Users/me/work/.codex' } };
    show(terminal, [deep], { cli: 'codex', accountId: 'deep', nonce: 1 });
    await start();
    expect(terminal.startSession).not.toHaveBeenCalled();
    expect(q('terminal-error')!.textContent).toContain('not-home-child');
  });

  it('keeps an unusable saved account out of the other accounts folder list', async () => {
    const terminal = makeTerminal();
    const deep: Account = { id: 'deep', cli: 'codex', name: 'deep', env: { CODEX_HOME: '/Users/me/work/.codex' } };
    show(terminal, [deep, CODEX2]);
    await start();
    expect(vi.mocked(terminal.startSession).mock.calls[0]![0].account_folders).toEqual(['/Users/me/.codex-second']);
  });

  it('sends the thinking depth only when one is chosen and the CLI takes it', async () => {
    const terminal = makeTerminal();
    show(terminal, [], { cli: 'codex', accountId: 'default:codex', nonce: 1 });
    // The depth is a start option behind ⚙.
    act(() => q('terminal-start-options')!.click());
    expect([...q('terminal-effort-select')!.querySelectorAll('option')].map((o) => o.value)).toEqual(['', 'minimal', 'low', 'medium', 'high', 'xhigh']);
    await start();
    expect(vi.mocked(terminal.startSession).mock.calls[0]![0].effort).toBeUndefined();

    act(() => setSelectValue(q('terminal-effort-select') as HTMLSelectElement, 'high'));
    await start();
    expect(vi.mocked(terminal.startSession).mock.calls[1]![0].effort).toBe('high');
  });

  it('hides the thinking depth for a CLI that has none', () => {
    show(makeTerminal(), [], { cli: 'opencode', accountId: 'default:opencode', nonce: 1 });
    act(() => q('terminal-start-options')!.click());
    expect(q('terminal-effort-select')).toBeNull();
  });

  it('refuses a sixth tab on one account and says why', async () => {
    const five = Array.from({ length: 5 }, (_, i): RunningSessionInfo => ({ session_id: `c${i}`, workspace_id: 'w-dev', agent: 'codex', activity: 'idle' }));
    const terminal = makeTerminal(five);
    show(terminal, [], { cli: 'codex', accountId: 'default:codex', nonce: 1 });
    await start();
    expect(terminal.startSession).not.toHaveBeenCalled();
    expect(q('terminal-error')!.textContent).toContain('이 계정은 5개까지 열 수 있습니다');
  });
});
