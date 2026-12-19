// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_AGENT_TABS } from '../../src/lib/browser/agent-tabs';
import { setLang } from '../../src/lib/i18n';
import type { RunningSessionInfo } from '../../src/lib/native/protocol';
import { DEFAULT_SETTINGS } from '../../src/lib/settings-store';
import type { BridgeRecord, BridgeState } from '../../src/sidepanel/bridge';
import type { TerminalAdapter } from '../../src/sidepanel/components/TerminalCanvas';
import type { AgentTabsController } from '../../src/sidepanel/hooks';
import type { OutputListener, TerminalController } from '../../src/sidepanel/terminal';
import { STOP_KEY } from '../../src/sidepanel/terminal-keys';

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

const record = (over: Partial<BridgeRecord>): BridgeRecord => ({ id: 1, at: 0, client: 'Codex', name: 'get_page', label: 'Read the page', status: 'ok', ms: 120, ...over });

const bridge = (records: BridgeRecord[] = []): BridgeState =>
  ({ enabled: false, status: { state: 'off' }, records, recordsFor: () => [], cards: [], port: 18741, clear: vi.fn() }) as unknown as BridgeState;

const S1: RunningSessionInfo = { session_id: 's1', workspace_id: 'w-dev', agent: 'codex', activity: 'busy' };
const S2: RunningSessionInfo = { session_id: 's2', workspace_id: 'w-dev', agent: 'claude', activity: 'idle' };

function makeTerminal(over: Partial<TerminalController> = {}): TerminalController {
  const sessions = over.sessions ?? [S1, S2];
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
    workspacesLoaded: true,
    session: sessions[sessions.length - 1] ?? null,
    sessions,
    endedSessions: [],
    selectedSessionId: sessions[0]?.session_id ?? null,
    activity: 'busy', task: null, exited: null, waitingSessionIds: [], limits: {},
    connect: vi.fn(), disconnect: vi.fn(), listWorkspaces: vi.fn(), refreshAgents: vi.fn(), addWorkspace: vi.fn(),
    openFolder: vi.fn(), renameWorkspace: vi.fn(), removeWorkspace: vi.fn(), startSession: vi.fn(), auditPersonal: vi.fn(),
    audit: vi.fn(), sendInput: vi.fn(), sendResize: vi.fn(), requestReplay: vi.fn(), stopSession: vi.fn(),
    selectSession: vi.fn(), dismissEnded: vi.fn(), attachImage: vi.fn(async () => '/tmp/s1/p.png'), removeImage: vi.fn(async () => {}),
    subscribeOutput: vi.fn((_fn: OutputListener) => () => {}), clearError: vi.fn(), pickFolder: vi.fn(async () => null), confirmProtection: vi.fn(), dismissProtection: vi.fn(), reportAccount: vi.fn(),
    ...over,
  };
}

describe('TerminalTab with the session screen on', () => {
  let host: HTMLDivElement;
  let root: Root;
  const q = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const click = (id: string) => act(() => q(id)!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  const show = (terminal: TerminalController, records: BridgeRecord[] = []) =>
    act(() =>
      root.render(
        <TerminalTab
          active settings={{ ...DEFAULT_SETTINGS, terminal: { enabled: true }, sessionScreen: true }} saveSettings={vi.fn(async () => {})}
          terminal={terminal} bridge={bridge(records)} agentTabs={agentTabs} openSettings={vi.fn()} isMac terminalFactory={adapter}
        />,
      ),
    );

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

  it('shows one tab per session, named by CLI, with the shown one selected', () => {
    show(makeTerminal());
    expect(q('session-tab-s1')!.textContent).toContain('Codex ①');
    expect(q('session-tab-s2')!.textContent).toContain('Claude Code ①');
    expect(q('session-tab-s1')!.getAttribute('aria-selected')).toBe('true');
    expect(q('session-tab-s2')!.getAttribute('aria-selected')).toBe('false');
  });

  it('names a session on a saved account by that account, numbered among the tabs that share the name', () => {
    const named = { id: 'codex2', cli: 'codex' as const, name: 'codex2', env: { CODEX_HOME: '/Users/me/.codex-second' } };
    const terminal = makeTerminal({
      sessions: [S1, { ...S1, session_id: 's3' }, { ...S1, session_id: 's4' }],
      endedSessions: [{ session_id: '', workspace_id: 'w-dev', agent: 'codex', account_id: 'codex2' }],
    });
    act(() =>
      root.render(
        <TerminalTab
          active settings={{ ...DEFAULT_SETTINGS, terminal: { enabled: true }, sessionScreen: true, accounts: [named] }} saveSettings={vi.fn(async () => {})}
          terminal={terminal} bridge={bridge()} agentTabs={agentTabs} openSettings={vi.fn()} isMac terminalFactory={adapter}
          sessionAccounts={{ accountOf: new Map([['s1', 'default:codex'], ['s3', 'codex2'], ['s4', 'codex2']]), expectStart: vi.fn() }}
        />,
      ),
    );
    expect(q('session-tab-s1')!.textContent).toContain('Codex ①');
    expect(q('session-tab-s3')!.textContent).toContain('codex2 ①');
    expect(q('session-tab-s4')!.textContent).toContain('codex2 ②');
    // The ended session restored from storage knows its account too.
    expect(q('session-tab-restored')!.textContent).toContain('codex2 ③');
  });

  it('offers "시작할 AI 설정" in the ▾ list and opens Settings at that section', () => {
    const openSettings = vi.fn();
    act(() =>
      root.render(
        <TerminalTab
          active settings={{ ...DEFAULT_SETTINGS, terminal: { enabled: true }, sessionScreen: true }} saveSettings={vi.fn(async () => {})}
          terminal={makeTerminal()} bridge={bridge()} agentTabs={agentTabs} openSettings={openSettings} isMac terminalFactory={adapter}
        />,
      ),
    );
    click('session-all');
    expect(q('all-sessions-menu')!.textContent).toContain('시작할 AI 설정');
    click('all-sessions-start-setting');
    expect(openSettings).toHaveBeenCalledWith('start-with');
    expect(q('all-sessions-menu')).toBeNull();
  });

  it('switches the shown session without starting or stopping anything', () => {
    const terminal = makeTerminal();
    show(terminal);
    click('session-tab-s2');
    expect(terminal.selectSession).toHaveBeenCalledWith('s2');
    expect(terminal.startSession).not.toHaveBeenCalled();
    expect(terminal.stopSession).not.toHaveBeenCalled();
    expect(terminal.sendInput).not.toHaveBeenCalled();
  });

  it('sends one stop key to the shown session when ■ is pressed once, and only while it is busy', () => {
    const terminal = makeTerminal();
    show(terminal);
    click('session-interrupt');
    expect(terminal.sendInput).toHaveBeenCalledTimes(1);
    expect(terminal.sendInput).toHaveBeenCalledWith(STOP_KEY, 's1');
    expect(terminal.stopSession).not.toHaveBeenCalled();

    show(makeTerminal({ selectedSessionId: 's2' }));
    expect((q('session-interrupt') as HTMLButtonElement).disabled).toBe(true);
  });

  it('opens the ＋ menu with the installed terminals, not models, and opens the start form on a pick', () => {
    const terminal = makeTerminal();
    show(terminal);
    expect(q('terminal-setup')).toBeNull();
    click('session-add');
    expect(q('new-session-menu')).not.toBeNull();
    expect(q('new-session-menu')!.textContent).not.toContain('연결한 모델');
    click('new-cli-default:opencode');
    expect(q('new-session-menu')).toBeNull();
    expect(q('terminal-setup')).not.toBeNull();
    expect(q('terminal-agent-select')).not.toBeNull();
  });

  it('blocks a new session at the helper cap and says why', () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ ...S1, session_id: `s${i}`, agent: i % 2 ? 'claude' : 'codex' }));
    show(makeTerminal({ sessions: many }));
    click('session-add');
    const items = host.querySelectorAll('[role=menuitem]');
    expect([...items].every((el) => el.getAttribute('aria-disabled') === 'true')).toBe(true);
    expect(host.textContent).toContain('8개까지');
  });

  it('disables a CLI whose account already has five tabs', () => {
    const five = Array.from({ length: 5 }, (_, i) => ({ ...S1, session_id: `c${i}` }));
    show(makeTerminal({ sessions: five }));
    click('session-add');
    expect(q('new-cli-default:codex')!.getAttribute('aria-disabled')).toBe('true');
    expect(q('new-cli-default:claude')!.getAttribute('aria-disabled')).toBeNull();
  });

  it('lists every session in ▾ with the ones waiting for the user first', () => {
    show(makeTerminal({ waitingSessionIds: ['s2'] }));
    click('session-all');
    const rows = [...host.querySelectorAll('[data-testid^="all-session-"]')].map((el) => el.getAttribute('data-testid'));
    expect(rows).toEqual(['all-session-s2', 'all-session-s1']);
    click('all-session-s2');
    expect((q('terminal-tab') as HTMLElement)).not.toBeNull();
  });

  it('shows a waiting session’s tab with a red dot, a busy one orange and a quiet one green', () => {
    show(makeTerminal({ sessions: [S1, S2, { ...S1, session_id: 's3', agent: 'agy' }], waitingSessionIds: ['s3'] }));
    const dot = (id: string) => q(`session-tab-${id}`)!.querySelector('[data-dot]')!.getAttribute('data-dot');
    expect(dot('s1')).toBe('orange');
    expect(dot('s2')).toBe('green');
    expect(dot('s3')).toBe('red');
  });

  it('opens the session menu with history of this session only, and the folder and end actions', () => {
    const terminal = makeTerminal();
    show(terminal, [record({ id: 1, name: 'get_page', sessionId: 's1' }), record({ id: 2, name: 'click', sessionId: 's2' }), record({ id: 3, name: 'scroll' })]);
    click('session-menu-button');
    click('session-menu-history');
    const rows = q('session-history')!.textContent!;
    expect(rows).toContain('get_page');
    expect(rows).not.toContain('click');
    expect(rows).not.toContain('scroll');

    click('session-menu-folder');
    expect(terminal.openFolder).toHaveBeenCalledWith('w-dev');
    expect(q('session-menu')).toBeNull();
  });

  it('asks before ending a session, and says the running task stops too', () => {
    const terminal = makeTerminal();
    show(terminal);
    click('session-menu-button');
    click('session-menu-end');
    expect(terminal.stopSession).not.toHaveBeenCalled();
    expect(q('terminal-stop-prompt')!.textContent).toContain('실행 중인 작업도 중지됩니다');
    click('terminal-stop-confirm');
    expect(terminal.stopSession).toHaveBeenCalledWith('s1');
  });

  it('cancelling the end prompt stops nothing', () => {
    const terminal = makeTerminal();
    show(terminal);
    click('session-menu-button');
    click('session-menu-end');
    click('terminal-stop-cancel');
    expect(terminal.stopSession).not.toHaveBeenCalled();
    expect(q('terminal-stop-prompt')).toBeNull();
  });

  it('sends a helper key once per press to the shown session', () => {
    const terminal = makeTerminal();
    show(terminal);
    click('session-menu-button');
    click('session-key-ctrl-c');
    expect(terminal.sendInput).toHaveBeenCalledTimes(1);
    expect(terminal.sendInput).toHaveBeenCalledWith('\x03', 's1');
  });

  it('shows each session’s own limits, orange from 30% and red from 5% remaining', () => {
    const terminal = makeTerminal({
      limits: { s1: [{ window: '5h', used_percent: 72 }, { window: 'weekly', used_percent: 96 }], s2: [{ window: '5h', used_percent: 1 }] },
    });
    show(terminal);
    click('session-menu-button');
    expect(q('limit-5시간')!.getAttribute('data-level')).toBe('low');
    expect(q('limit-주간')!.getAttribute('data-level')).toBe('out');
    expect(host.querySelectorAll('[data-testid^="limit-"]').length).toBe(2);
  });

  it('offers the thinking depths of the shown CLI in the menu, says what the session started with, and hides it for OpenCode', () => {
    show(makeTerminal());
    click('session-menu-button');
    const select = q('session-thinking') as HTMLSelectElement;
    expect(select.disabled).toBe(false);
    // Codex: no 'max'.
    expect([...select.options].map((o) => o.value)).toEqual(['', 'minimal', 'low', 'medium', 'high', 'xhigh']);
    expect(q('session-thinking-note')!.textContent).toContain('CLI 기본값으로 시작');
    expect(q('session-thinking-note')!.textContent).toContain('다음 시작이나 이어서 하기부터');

    show(makeTerminal({ sessions: [{ ...S1, agent: 'opencode' }] }));
    expect(q('session-thinking')).toBeNull();
    expect(q('session-menu')!.textContent).toContain('남은 한도를 알려주지 않음');
  });

  it('keeps a depth picked in the menu for that CLI and account, and sends it with the next start', async () => {
    const terminal = makeTerminal({ selectedSessionId: 's2' });
    show(terminal);
    click('session-menu-button');
    const select = q('session-thinking') as HTMLSelectElement;
    act(() => {
      select.value = 'high';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect((q('session-thinking') as HTMLSelectElement).value).toBe('high');
    // The running session is untouched: nothing is sent to it.
    expect(terminal.sendInput).not.toHaveBeenCalled();
    // The start form of the same CLI shows the same choice.
    click('session-add');
    click('new-cli-default:claude');
    expect(q('terminal-start-options')!.textContent).toContain('high');
    click('terminal-start-options');
    expect((q('terminal-effort-select') as HTMLSelectElement).value).toBe('high');
  });

  it('shows protection when the helper reported it, and no folder list without rights', () => {
    show(makeTerminal({ sessions: [{ ...S1, protection: { status: 'orange', reasons: ['일부 폴더만 보호'], needs_confirm: false } }] }));
    click('session-menu-button');
    expect(q('session-protection')!.textContent).toContain('일부 폴더만 보호');
    expect(q('session-rights')!.querySelector('ul')).toBeNull();
  });

  it('attaches a photo through the helper, types its path into that session, and shows a preview row only then', async () => {
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
    const terminal = makeTerminal();
    show(terminal);
    expect(q('session-photos')).toBeNull();
    click('session-menu-button');
    const file = new File([new Uint8Array([1, 2, 3])], 'cat.png', { type: 'image/png' });
    const input = q('session-photo-input') as HTMLInputElement;
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(terminal.attachImage).toHaveBeenCalledWith('s1', 'image/png', 'AQID');
    expect(terminal.sendInput).toHaveBeenCalledWith('/tmp/s1/p.png ', 's1');
    expect(q('session-photos')).not.toBeNull();

    await act(async () => {
      q('session-photo-remove-/tmp/s1/p.png')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(terminal.removeImage).toHaveBeenCalledWith('s1', '/tmp/s1/p.png');
    expect(q('session-photos')).toBeNull();
  });

  it('refuses a non-photo file without calling the helper', async () => {
    const terminal = makeTerminal();
    show(terminal);
    click('session-menu-button');
    const input = q('session-photo-input') as HTMLInputElement;
    Object.defineProperty(input, 'files', { value: [new File(['x'], 'a.txt', { type: 'text/plain' })], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(terminal.attachImage).not.toHaveBeenCalled();
    expect(q('session-photo-error')!.textContent).toContain('png');
  });

  it('closes an ended tab from its notice', () => {
    const terminal = makeTerminal({
      sessions: [S2],
      endedSessions: [{ session_id: 'e1', workspace_id: 'w-dev', agent: 'codex', code: 0 }],
      selectedSessionId: 'e1',
      exited: { session_id: 'e1', workspace_id: 'w-dev', agent: 'codex', code: 0 },
    });
    show(terminal);
    expect(q('session-tab-e1')!.querySelector('[data-dot]')).toBeNull();
    click('terminal-dismiss-ended');
    expect(terminal.dismissEnded).toHaveBeenCalledWith('e1');
  });

  it('keeps the old single-session layout when the setting is off', () => {
    act(() =>
      root.render(
        <TerminalTab
          active settings={{ ...DEFAULT_SETTINGS, sessionScreen: false, terminal: { enabled: true } }} saveSettings={vi.fn(async () => {})}
          terminal={makeTerminal({ sessions: [S1], selectedSessionId: 's1' })} bridge={bridge()} agentTabs={agentTabs} openSettings={vi.fn()} isMac terminalFactory={adapter}
        />,
      ),
    );
    expect(q('terminal-session-strip')).toBeNull();
    expect(q('session-line')).toBeNull();
    expect(q('terminal-status-bar')).not.toBeNull();
    expect(q('terminal-stop')).not.toBeNull();
  });
});
