// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_AGENT_TABS } from '../../src/lib/browser/agent-tabs';
import { setLang } from '../../src/lib/i18n';
import type { RunningSessionInfo } from '../../src/lib/native/protocol';
import { DEFAULT_SETTINGS } from '../../src/lib/settings-store';
import type { BridgeState } from '../../src/sidepanel/bridge';
import type { TerminalAdapter } from '../../src/sidepanel/components/TerminalCanvas';
import type { AgentTabsController } from '../../src/sidepanel/hooks';
import type { CliDraft } from '../../src/sidepanel/sessions/useCliScreen';
import type { OutputListener, TerminalController } from '../../src/sidepanel/terminal';
import type { ProtectionPrompt } from '../../src/sidepanel/terminal-protection';

// A CLI picked in ＋ has a tab of its own (the new-session tab): on it the terminal screen shows only the start form,
// never the running session it was opened over, and that session keeps running untouched.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// No saved projects: a start asks for folder protection with no folders.
vi.stubGlobal('chrome', { storage: { local: { get: async () => ({}) }, session: { get: async () => ({}) }, onChanged: { addListener: () => {}, removeListener: () => {} } } });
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
const RUNNING: RunningSessionInfo = { session_id: 's-claude', workspace_id: 'w-dev', agent: 'claude', activity: 'busy' } as RunningSessionInfo;

function makeTerminal(sessions: RunningSessionInfo[]): TerminalController {
  return {
    connectionState: 'connected',
    hello: {
      type: 'hello', version: '0.1.3', os: 'darwin',
      agents: [
        { id: 'claude', name: 'Claude Code', tier: 'full' },
        { id: 'codex', name: 'Codex', tier: 'experimental' },
      ],
    },
    workspaces: [{ workspace_id: 'w-dev', mode: 'developer', name: 'palinurus', last_used: '2026-12-14T01:00:00Z' }],
    workspacesLoaded: true, session: sessions[0] ?? null, sessions, endedSessions: [], selectedSessionId: sessions[0]?.session_id ?? null,
    activity: 'busy', task: null, exited: null, waitingSessionIds: [], limits: {},
    connect: vi.fn(), disconnect: vi.fn(), listWorkspaces: vi.fn(), refreshAgents: vi.fn(), addWorkspace: vi.fn(), openFolder: vi.fn(),
    renameWorkspace: vi.fn(), removeWorkspace: vi.fn(), startSession: vi.fn(), auditPersonal: vi.fn(), audit: vi.fn(), sendInput: vi.fn(),
    sendResize: vi.fn(), requestReplay: vi.fn(), stopSession: vi.fn(), selectSession: vi.fn(), dismissEnded: vi.fn(),
    attachImage: vi.fn(async () => ''), removeImage: vi.fn(async () => {}), subscribeOutput: vi.fn((_fn: OutputListener) => () => {}), clearError: vi.fn(),
    pickFolder: vi.fn(async () => null), confirmProtection: vi.fn(), dismissProtection: vi.fn(), reportAccount: vi.fn(),
  };
}

const ORANGE: ProtectionPrompt = { kind: 'partial', status: { status: 'orange', reasons: ['내 MCP 서버는 보호 밖에서 실행됩니다'], needs_confirm: true } };
const CODEX: CliDraft = { id: 'd1', cli: 'codex', accountId: 'default:codex' };
const CLAUDE: CliDraft = { id: 'd2', cli: 'claude', accountId: 'default:claude' };

describe('TerminalTab on the new-session tab', () => {
  let host: HTMLDivElement;
  let root: Root;
  const onDraftStarted = vi.fn();
  const onDraftClosed = vi.fn();
  const q = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const show = (terminal: TerminalController, draft: CliDraft | undefined) =>
    act(() =>
      root.render(
        <TerminalTab
          active settings={{ ...DEFAULT_SETTINGS, terminal: { enabled: true }, sessionScreen: true }} saveSettings={vi.fn(async () => {})}
          terminal={terminal} bridge={bridge} agentTabs={agentTabs} openSettings={vi.fn()} isMac terminalFactory={adapter}
          onDraftStarted={onDraftStarted} onDraftClosed={onDraftClosed}
          sessionAccounts={{ accountOf: new Map([[RUNNING.session_id, 'default:claude']]), expectStart: vi.fn() }}
          embedded={{ selectNonce: 0, draft }}
        />,
      ),
    );
  const viewport = () => host.querySelector<HTMLElement>('.terminal-viewport')!;
  const cliName = () => q('terminal-fixed-agent')!.textContent;
  const wsSelect = () => q('terminal-workspace-select') as HTMLSelectElement;
  const start = async () => act(async () => void q('terminal-start')!.click());

  beforeEach(() => {
    setLang('ko');
    onDraftStarted.mockReset();
    onDraftClosed.mockReset();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('shows only the start form for the picked CLI, hiding (not ending) the running session', () => {
    const terminal = makeTerminal([RUNNING]);
    show(terminal, CODEX);
    expect(q('terminal-start')).not.toBeNull();
    // The CLI was picked in ＋: it is named, not offered again.
    expect(cliName()).toBe('Codex');
    expect(q('terminal-agent-select')).toBeNull();
    expect(q('session-line')).toBeNull();
    expect(q('cli-chat')).toBeNull();
    expect(viewport().style.display).toBe('none');
    expect(terminal.stopSession).not.toHaveBeenCalled();
  });

  it('starting keeps the tab until its session runs; only then does the tab give way', async () => {
    const terminal = makeTerminal([RUNNING]);
    show(terminal, CODEX);
    await start();
    expect(vi.mocked(terminal.startSession).mock.calls[0]![0].agent).toBe('codex');
    expect(onDraftStarted).not.toHaveBeenCalled();
    show({ ...terminal, sessions: [RUNNING, { ...RUNNING, session_id: 's-codex', agent: 'codex' }] }, CODEX);
    expect(onDraftStarted).toHaveBeenCalledWith('d1');
    expect(terminal.stopSession).not.toHaveBeenCalled();
  });

  it('a refused start’s prompt stays on its own tab: another new-session tab shows its own form, without that prompt', async () => {
    const terminal = makeTerminal([RUNNING]);
    show(terminal, CLAUDE);
    await start();
    const refused = { ...terminal, protectionPrompt: ORANGE };
    show(refused, CLAUDE);
    expect(q('protection-prompt')).not.toBeNull();
    expect(q('terminal-start')).toBeNull();
    expect(onDraftStarted).not.toHaveBeenCalled();

    show(refused, CODEX);
    expect(q('protection-prompt')).toBeNull();
    expect(q('protection-confirm')).toBeNull();
    expect(cliName()).toBe('Codex');

    show(refused, undefined);
    expect(q('protection-prompt')).toBeNull();
    show(refused, CLAUDE);
    expect(q('protection-prompt')).not.toBeNull();
  });

  it('each new-session tab keeps its own choices: a folder picked on one tab never changes another', () => {
    const base = makeTerminal([RUNNING]);
    const terminal = { ...base, workspaces: [...base.workspaces, { workspace_id: 'w-dev2', mode: 'developer' as const, name: 'second', last_used: '2026-12-14T01:00:00Z' }] };
    const pick = (id: string) => act(() => {
      wsSelect().value = id;
      wsSelect().dispatchEvent(new Event('change', { bubbles: true }));
    });
    show(terminal, CODEX);
    pick('w-dev2');
    show(terminal, CLAUDE);
    expect(cliName()).toBe('Claude Code');
    pick('w-dev');
    show(terminal, CODEX);
    expect(wsSelect().value).toBe('w-dev2');
    expect(cliName()).toBe('Codex');
    show(terminal, CLAUDE);
    expect(wsSelect().value).toBe('w-dev');
  });

  it('cancelling on the tab closes that tab and starts nothing', () => {
    const terminal = makeTerminal([RUNNING]);
    show(terminal, CODEX);
    act(() => q('terminal-new-cancel')!.click());
    expect(onDraftClosed).toHaveBeenCalledWith('d1');
    expect(terminal.startSession).not.toHaveBeenCalled();
  });

  it('back on the running session, its screen is as it was and the form is gone', () => {
    const terminal = makeTerminal([RUNNING]);
    show(terminal, CODEX);
    show(terminal, undefined);
    expect(q('terminal-start')).toBeNull();
    expect(q('session-line')).not.toBeNull();
    expect(viewport().style.display).not.toBe('none');
  });
});
