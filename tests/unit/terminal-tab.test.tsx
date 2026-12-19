// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { MAX_AGENT_TABS } from '../../src/lib/browser/agent-tabs';
import { DEFAULT_SETTINGS, type Settings } from '../../src/lib/settings-store';
import type { BridgeState } from '../../src/sidepanel/bridge';
import type { AgentTabsController } from '../../src/sidepanel/hooks';
import type { OutputListener, TerminalController } from '../../src/sidepanel/terminal';
import type { TerminalAdapter } from '../../src/sidepanel/components/TerminalCanvas';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { TerminalTab } = await import('../../src/sidepanel/components/TerminalTab');

interface FakeTerminalAdapter extends TerminalAdapter {
  written: string[];
  fitCalls: number;
  triggerInput: (data: string) => void;
  setSize: (cols: number, rows: number) => void;
}

function makeFakeAdapter(initialCols = 80, initialRows = 24): FakeTerminalAdapter {
  let cols = initialCols;
  let rows = initialRows;
  let dataListener: ((data: string) => void) | null = null;
  const decoder = new TextDecoder();
  const written: string[] = [];
  const adapter: FakeTerminalAdapter = {
    written,
    fitCalls: 0,
    get cols() {
      return cols;
    },
    get rows() {
      return rows;
    },
    open: vi.fn(),
    write: vi.fn((data: string | Uint8Array) => {
      written.push(typeof data === 'string' ? data : decoder.decode(data));
    }),
    reset: vi.fn(() => {
      written.length = 0;
    }),
    fit: vi.fn(() => {
      adapter.fitCalls += 1;
    }),
    focus: vi.fn(),
    onData: vi.fn((fn: (data: string) => void) => {
      dataListener = fn;
      return { dispose: () => { dataListener = null; } };
    }),
    dispose: vi.fn(),
    triggerInput: (data: string) => {
      dataListener?.(data);
    },
    setSize: (c: number, r: number) => {
      cols = c;
      rows = r;
    },
  };
  return adapter;
}

function makeBridgeMock(overrides: Partial<BridgeState> = {}): BridgeState {
  return {
    enabled: false,
    status: { state: 'off' },
    records: [],
    recordsFor: () => [],
    cards: [],
    port: 18741,
    clear: vi.fn(),
    delegates: { runs: [], diagnosisOf: () => undefined, isDiagnosing: () => false, stop: vi.fn() },
    ...overrides,
  };
}

function makeAgentTabsMock(overrides: Partial<AgentTabsController> = {}): AgentTabsController {
  return {
    ids: [],
    count: 0,
    max: MAX_AGENT_TABS,
    discardedCount: 0,
    register: vi.fn(),
    touch: vi.fn(),
    unregister: vi.fn(),
    replace: vi.fn(),
    setRunning: vi.fn(),
    onRemoved: vi.fn(() => () => {}),
    onReplaced: vi.fn(() => () => {}),
    cleanup: vi.fn(async () => ({ closed: [], ungrouped: [] })),
    current: () => ({ ids: [], count: 0, max: MAX_AGENT_TABS, discardedCount: 0 }),
    ...overrides,
  };
}

function makeTerminalMock(overrides: Partial<TerminalController> = {}) {
  const outputListeners = new Set<OutputListener>();
  const ctrl: TerminalController = {
    connectionState: 'connected',
    hello: {
      type: 'hello',
      version: '0.1.3',
      os: 'darwin',
      agents: [
        { id: 'claude', name: 'Claude Code', version: '1.2.3', tier: 'full' },
        { id: 'codex', name: 'Codex', version: '0.3.0', tier: 'experimental' },
      ],
    },
    workspaces: [
      { workspace_id: 'w-assist', mode: 'assistant', name: '이사 준비', last_used: '2026-12-14T00:00:00Z' },
      { workspace_id: 'w-dev', mode: 'developer', name: 'palinurus', last_used: '2026-12-14T01:00:00Z' },
    ],
    workspacesLoaded: true,
    session: overrides.session ?? null,
    sessions: overrides.session ? [overrides.session] : [],
    endedSessions: [],
    selectedSessionId: overrides.session?.session_id ?? null,
    waitingSessionIds: [],
    limits: {},
    activity: null,
    task: null,
    exited: null,
    selectSession: vi.fn(),
    dismissEnded: vi.fn(),
    attachImage: vi.fn(async () => '/tmp/photo.png'),
    removeImage: vi.fn(async () => {}),
    connect: vi.fn(),
    disconnect: vi.fn(),
    listWorkspaces: vi.fn(),
    refreshAgents: vi.fn(),
    addWorkspace: vi.fn(),
    openFolder: vi.fn(),
    renameWorkspace: vi.fn(),
    removeWorkspace: vi.fn(),
    startSession: vi.fn(),
    auditPersonal: vi.fn(),
    audit: vi.fn(),
    sendInput: vi.fn(),
    sendResize: vi.fn(),
    requestReplay: vi.fn(),
    stopSession: vi.fn(),
    subscribeOutput: vi.fn((fn: OutputListener) => {
      outputListeners.add(fn);
      return () => outputListeners.delete(fn);
    }),
    clearError: vi.fn(), pickFolder: vi.fn(async () => null), confirmProtection: vi.fn(), dismissProtection: vi.fn(), reportAccount: vi.fn(),
    ...overrides,
  };
  const emitOutput = (text: string, source: 'event' | 'replay' | 'reset' = 'event') => {
    const bytes = new TextEncoder().encode(text);
    for (const fn of outputListeners) fn(bytes, source);
  };
  return { ctrl, emitOutput };
}

function setSelectValue(el: HTMLSelectElement, val: string) {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(el, val);
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('TerminalTab', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    // happy-dom lays nothing out; the terminal only reports a size from a container that has one.
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
    setLang('ko');
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  it('shows a coming-soon notice when not on macOS', () => {
    const { ctrl } = makeTerminalMock();
    act(() =>
      root.render(
        <TerminalTab
          active={true}
          settings={{ ...DEFAULT_SETTINGS, sessionScreen: false, terminal: { enabled: true } }}
          saveSettings={vi.fn(async () => {})}
          terminal={ctrl}
          bridge={makeBridgeMock()}
          openSettings={vi.fn()}
          isMac={false}
        />,
      ),
    );
    const notice = host.querySelector('[data-testid="terminal-unsupported"]');
    expect(notice).not.toBeNull();
    expect(notice?.textContent).toContain('곧 지원');
    expect(host.querySelector('[data-testid="terminal-canvas"]')).toBeNull();
  });

  it('offers experimental agents in assistant workspaces too, since the mode follows the adapter', () => {
    const { ctrl } = makeTerminalMock();
    const adapter = makeFakeAdapter(90, 28);
    act(() =>
      root.render(
        <TerminalTab
          active={true}
          settings={{ ...DEFAULT_SETTINGS, sessionScreen: false, terminal: { enabled: true } }}
          saveSettings={vi.fn(async () => {})}
          terminal={ctrl}
          bridge={makeBridgeMock()}
          openSettings={vi.fn()}
          isMac={true}
          terminalFactory={() => adapter}
        />,
      ),
    );

    const agentSelect = () => host.querySelector<HTMLSelectElement>('[data-testid="terminal-agent-select"]')!;
    const wsSelect = host.querySelector<HTMLSelectElement>('[data-testid="terminal-workspace-select"]')!;

    // Assistant workspace selected first -> Claude Code and Codex (experimental) both offered
    expect(wsSelect.value).toBe('w-assist');
    expect([...agentSelect().options].map((o) => o.value)).toEqual(['claude', 'codex']);

    // The developer workspace offers both as well
    act(() => {
      setSelectValue(wsSelect, 'w-dev');
    });
    expect([...agentSelect().options].map((o) => o.value)).toEqual(['claude', 'codex']);
    expect(agentSelect().options[1].textContent).toContain('실험');
  });

  it('blocks assistant start and resume while risky confirmations are off, even with a developer workspace selected', async () => {
    const { ctrl } = makeTerminalMock({ exited: { session_id: 'ended', workspace_id: 'w-assist', agent: 'claude', code: 0 } });
    const adapter = makeFakeAdapter(96, 30);
    const saveSettings = vi.fn(async () => {});
    const settings: Settings = { ...DEFAULT_SETTINGS, sessionScreen: false, confirmRisky: false, terminal: { enabled: true } };
    act(() => root.render(<TerminalTab active settings={settings} saveSettings={saveSettings} terminal={ctrl}
      bridge={makeBridgeMock()} openSettings={vi.fn()} isMac terminalFactory={() => adapter} />));
    const start = host.querySelector<HTMLButtonElement>('[data-testid="terminal-start"]')!;
    const resume = host.querySelector<HTMLButtonElement>('[data-testid="terminal-resume"]')!;
    expect(start.disabled).toBe(true);
    expect(host.querySelector('[data-testid="terminal-confirm-required"]')).not.toBeNull();
    act(() => setSelectValue(host.querySelector<HTMLSelectElement>('[data-testid="terminal-workspace-select"]')!, 'w-dev'));
    expect(resume.disabled).toBe(true);
    act(() => resume.click());
    expect(ctrl.startSession).not.toHaveBeenCalled();
    await act(async () => start.click());
    expect(ctrl.startSession).toHaveBeenCalledWith(expect.objectContaining({ workspace_id: 'w-dev' }));
  });

  it('offers Resume for a session that ended before the panel opened, without an exit code', async () => {
    const { ctrl } = makeTerminalMock({ exited: { session_id: '', workspace_id: 'w-assist', agent: 'claude' } });
    const adapter = makeFakeAdapter(96, 30);
    act(() => root.render(<TerminalTab active settings={{ ...DEFAULT_SETTINGS, sessionScreen: false, terminal: { enabled: true } }}
      saveSettings={vi.fn(async () => {})} terminal={ctrl} bridge={makeBridgeMock()} openSettings={vi.fn()} isMac
      terminalFactory={() => adapter} />));
    const bar = host.querySelector('[data-testid="terminal-exited"]')!;
    expect(bar.textContent).toContain('세션이 끝났습니다');
    expect(bar.textContent).not.toContain('코드');
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="terminal-resume"]')!.click());
    expect(ctrl.startSession).toHaveBeenCalledWith(expect.objectContaining({ workspace_id: 'w-assist', agent: 'claude', resume: true }));
  });

  it('in tabs mode an ended session shows its bar without the start form until the user asks for other settings', () => {
    const { ctrl } = makeTerminalMock({ exited: { session_id: 'ended', workspace_id: 'w-assist', agent: 'claude', code: 0 } });
    const adapter = makeFakeAdapter(96, 30);
    act(() => root.render(<TerminalTab active settings={{ ...DEFAULT_SETTINGS, sessionScreen: true, terminal: { enabled: true } }}
      saveSettings={vi.fn(async () => {})} terminal={ctrl} bridge={makeBridgeMock()} openSettings={vi.fn()} isMac
      terminalFactory={() => adapter} />));
    expect(host.querySelector('[data-testid="terminal-exited"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="terminal-start"]')).toBeNull();
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="terminal-start-other"]')!.click());
    expect(host.querySelector('[data-testid="terminal-start"]')).not.toBeNull();
  });

  it('shows the helper error message as plain text', () => {
    const { ctrl } = makeTerminalMock({ lastError: 'claude is not installed <img src=x onerror=alert(1)>' });
    const adapter = makeFakeAdapter(96, 30);
    act(() => root.render(<TerminalTab active settings={{ ...DEFAULT_SETTINGS, sessionScreen: false, terminal: { enabled: true } }}
      saveSettings={vi.fn(async () => {})} terminal={ctrl} bridge={makeBridgeMock()} openSettings={vi.fn()} isMac
      terminalFactory={() => adapter} />));
    const bar = host.querySelector('[data-testid="terminal-error"]')!;
    expect(bar.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(bar.querySelector('img')).toBeNull();
  });

  it('auto-enables MCP bridge on start and forwards start with cols/rows and MCP port/token', async () => {
    const { ctrl } = makeTerminalMock();
    const adapter = makeFakeAdapter(96, 30);
    const saveSettings = vi.fn<(s: Settings) => Promise<void>>(async () => {});
    const settings: Settings = { ...DEFAULT_SETTINGS, sessionScreen: false, terminal: { enabled: true } };

    act(() =>
      root.render(
        <TerminalTab
          active={true}
          settings={settings}
          saveSettings={saveSettings}
          terminal={ctrl}
          bridge={makeBridgeMock()}
          openSettings={vi.fn()}
          isMac={true}
          terminalFactory={() => adapter}
        />,
      ),
    );

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="terminal-start"]')!.click();
    });

    // MCP bridge was auto-enabled with a generated token and default port
    expect(saveSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        bridge: expect.objectContaining({ enabled: true, port: 18741, token: expect.any(String) }),
      }),
    );
    const savedBridge = saveSettings.mock.calls[0][0].bridge!;
    expect(savedBridge.token!.length).toBeGreaterThanOrEqual(32);

    expect(ctrl.startSession).toHaveBeenCalledWith({
      account_folders: [],
      workspace_id: 'w-assist',
      agent: 'claude',
      cols: 96,
      rows: 30,
      mcp: { port: 18741, token: savedBridge.token },
    });
  });

  it('shows a readable label, never the internal id, when the running session workspace was removed', () => {
    const { ctrl } = makeTerminalMock({
      session: { session_id: 's1', workspace_id: 'SAFKFADQL3AWK7LXWBIFOOZIXT', agent: 'claude', activity: 'busy' },
      activity: 'busy',
    });
    act(() =>
      root.render(
        <TerminalTab
          active={true}
          settings={{ ...DEFAULT_SETTINGS, sessionScreen: false, terminal: { enabled: true } }}
          saveSettings={vi.fn(async () => {})}
          terminal={ctrl}
          bridge={makeBridgeMock()}
          openSettings={vi.fn()}
          isMac={true}
          terminalFactory={() => makeFakeAdapter(80, 24)}
        />,
      ),
    );
    const statusText = host.querySelector('[data-testid="terminal-status-bar"]')?.textContent ?? '';
    expect(statusText).toContain('삭제된 작업 공간');
    expect(statusText).not.toContain('SAFKFADQL3AWK7LXWBIFOOZIXT');
  });

  it('forwards terminal input to sendInput, writes output events to terminal, and updates status bar on task_changed and activity', () => {
    const { ctrl, emitOutput } = makeTerminalMock({
      session: { session_id: 's1', workspace_id: 'w-assist', agent: 'claude', activity: 'busy' },
      activity: 'busy',
      task: { task_id: 't1', title: '전입신고', status: 'running' },
    });
    const adapter = makeFakeAdapter(80, 24);

    act(() =>
      root.render(
        <TerminalTab
          active={true}
          settings={{ ...DEFAULT_SETTINGS, sessionScreen: false, terminal: { enabled: true } }}
          saveSettings={vi.fn(async () => {})}
          terminal={ctrl}
          bridge={makeBridgeMock()}
          openSettings={vi.fn()}
          isMac={true}
          terminalFactory={() => adapter}
        />,
      ),
    );

    // Status bar shows mode, workspace, agent, task, and busy state
    const statusText = host.querySelector('[data-testid="terminal-status-bar"]')?.textContent ?? '';
    expect(statusText).toContain('비서');
    expect(statusText).toContain('이사 준비');
    expect(statusText).toContain('Claude Code');
    expect(statusText).toContain('Task: 전입신고');
    expect(host.querySelector('[data-testid="terminal-activity"]')?.getAttribute('data-state')).toBe('busy');

    // User types -> sendInput called
    act(() => {
      adapter.triggerInput('hello\r');
    });
    expect(ctrl.sendInput).toHaveBeenCalledWith('hello\r', 's1');

    // Output arrives -> written to xterm
    act(() => {
      emitOutput('hi from pty\r\n', 'event');
    });
    expect(adapter.written).toContain('hi from pty\r\n');

    // Stop and open folder buttons work
    act(() => {
      host.querySelector<HTMLButtonElement>('[data-testid="terminal-open-folder"]')!.click();
      host.querySelector<HTMLButtonElement>('[data-testid="terminal-stop"]')!.click();
    });
    expect(ctrl.openFolder).toHaveBeenCalledWith('w-assist');
    expect(ctrl.stopSession).not.toHaveBeenCalled();
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="terminal-stop-cancel"]')!.click());
    expect(ctrl.stopSession).not.toHaveBeenCalled();
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="terminal-stop"]')!.click());
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="terminal-stop-confirm"]')!.click());
    expect(ctrl.stopSession).toHaveBeenCalledTimes(1);
  });

  it('renders waiting cards in the top drawer and sends resize on drawer open and close after fit()', () => {
    const { ctrl } = makeTerminalMock({
      session: { session_id: 's1', workspace_id: 'w-assist', agent: 'claude', activity: 'busy' },
      activity: 'busy',
    });
    const adapter = makeFakeAdapter(80, 24);
    const settings: Settings = { ...DEFAULT_SETTINGS, sessionScreen: false, terminal: { enabled: true } };

    // Initially no waiting card -> no drawer
    act(() =>
      root.render(
        <TerminalTab
          active={true}
          settings={settings}
          saveSettings={vi.fn(async () => {})}
          terminal={ctrl}
          bridge={makeBridgeMock()}
          openSettings={vi.fn()}
          isMac={true}
          terminalFactory={() => adapter}
        />,
      ),
    );
    expect(host.querySelector('[data-testid="terminal-drawer"]')).toBeNull();
    const fitCountBefore = adapter.fitCalls;

    // Drawer opens -> terminal shrinks -> fit() computes fewer rows -> resize sent
    adapter.fit = vi.fn(() => {
      adapter.fitCalls += 1;
      adapter.setSize(80, 16);
    });
    act(() =>
      root.render(
        <TerminalTab
          active={true}
          settings={settings}
          saveSettings={vi.fn(async () => {})}
          terminal={ctrl}
          bridge={makeBridgeMock({
            cards: [{ id: 'c1', kind: 'confirm', owner: { label: 'Claude Code ①' }, card: { what: 'Pay now', kind: 'pay', client: 'Claude Code', answer: vi.fn() } }],
          })}
          openSettings={vi.fn()}
          isMac={true}
          terminalFactory={() => adapter}
        />,
      ),
    );

    expect(host.querySelector('[data-testid="terminal-drawer"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="bridge-confirm-bar"]')?.textContent).toContain('Pay now');
    expect(adapter.fitCalls).toBeGreaterThan(fitCountBefore);
    expect(ctrl.sendResize).toHaveBeenCalledWith(80, 16);

    // Drawer closes -> terminal expands -> fit() computes original rows -> resize sent again
    adapter.fit = vi.fn(() => {
      adapter.fitCalls += 1;
      adapter.setSize(80, 24);
    });
    act(() =>
      root.render(
        <TerminalTab
          active={true}
          settings={settings}
          saveSettings={vi.fn(async () => {})}
          terminal={ctrl}
          bridge={makeBridgeMock()}
          openSettings={vi.fn()}
          isMac={true}
          terminalFactory={() => adapter}
        />,
      ),
    );

    expect(host.querySelector('[data-testid="terminal-drawer"]')).toBeNull();
    expect(ctrl.sendResize).toHaveBeenLastCalledWith(80, 24);
  });

  it('auto-selects newly added workspace_id from lastAddedWorkspaceId', () => {
    const { ctrl } = makeTerminalMock({
      workspaces: [
        { workspace_id: 'w-assist', mode: 'assistant', name: '이사 준비', last_used: '' },
        { workspace_id: 'w-new', mode: 'developer', name: '새 프로젝트', last_used: '' },
      ],
      lastAddedWorkspaceId: 'w-new',
    });
    const adapter = makeFakeAdapter(80, 24);

    act(() =>
      root.render(
        <TerminalTab
          active={true}
          settings={{ ...DEFAULT_SETTINGS, sessionScreen: false, terminal: { enabled: true } }}
          saveSettings={vi.fn(async () => {})}
          terminal={ctrl}
          bridge={makeBridgeMock()}
          openSettings={vi.fn()}
          isMac={true}
          terminalFactory={() => adapter}
        />,
      ),
    );

    const wsSelect = host.querySelector<HTMLSelectElement>('[data-testid="terminal-workspace-select"]')!;
    expect(wsSelect.value).toBe('w-new');
  });

  it('sends resize when container dimensions change via ResizeObserver and supports resuming an exited session', async () => {
    const observers: Array<() => void> = [];
    const origRO = globalThis.ResizeObserver;
    class FakeResizeObserver {
      private cb: () => void;
      constructor(cb: () => void) {
        this.cb = cb;
      }
      observe() {
        observers.push(this.cb);
      }
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);

    try {
      const { ctrl } = makeTerminalMock({
        session: { session_id: 's1', workspace_id: 'w-assist', agent: 'claude', activity: 'busy' },
        activity: 'busy',
      });
      const adapter = makeFakeAdapter(80, 24);
      const settings: Settings = { ...DEFAULT_SETTINGS, sessionScreen: false, terminal: { enabled: true }, bridge: { enabled: true, port: 18741, token: 'a'.repeat(64) } };

      act(() =>
        root.render(
          <TerminalTab
            active={true}
            settings={settings}
            saveSettings={vi.fn(async () => {})}
            terminal={ctrl}
            bridge={makeBridgeMock()}
            openSettings={vi.fn()}
            isMac={true}
            terminalFactory={() => adapter}
          />,
        ),
      );

      adapter.fit = vi.fn(() => {
        adapter.fitCalls += 1;
        adapter.setSize(110, 32);
      });
      act(() => {
        for (const cb of observers) cb();
      });
      expect(ctrl.sendResize).toHaveBeenCalledWith(110, 32);

      // Render exited state -> click Resume -> sends start with resume: true and task_id
      const { ctrl: exitedCtrl } = makeTerminalMock({
        session: null,
        exited: { session_id: 's1', workspace_id: 'w-assist', agent: 'claude', code: 0, task_id: 'task-9' },
      });
      act(() =>
        root.render(
          <TerminalTab
            active={true}
            settings={settings}
            saveSettings={vi.fn(async () => {})}
            terminal={exitedCtrl}
            bridge={makeBridgeMock()}
            openSettings={vi.fn()}
            isMac={true}
            terminalFactory={() => adapter}
          />,
        ),
      );

      expect(host.querySelector('[data-testid="terminal-exited"]')).not.toBeNull();
      await act(async () => {
        host.querySelector<HTMLButtonElement>('[data-testid="terminal-resume"]')!.click();
      });
      expect(exitedCtrl.startSession).toHaveBeenCalledWith(
        expect.objectContaining({
          workspace_id: 'w-assist',
          agent: 'claude',
          resume: true,
          task_id: 'task-9',
        }),
      );
    } finally {
      vi.stubGlobal('ResizeObserver', origRO);
    }
  });

  it('shows agent tab count with discarded count and runs batch cleanup from the top button', async () => {
    const { ctrl } = makeTerminalMock({
      session: { session_id: 's1', workspace_id: 'w-assist', agent: 'claude', activity: 'busy' },
      activity: 'busy',
    });
    const agentTabs = makeAgentTabsMock({ ids: [10, 11, 12], count: 3, max: 6, discardedCount: 1 });
    const adapter = makeFakeAdapter(80, 24);

    act(() =>
      root.render(
        <TerminalTab
          active={true}
          settings={{ ...DEFAULT_SETTINGS, sessionScreen: false, terminal: { enabled: true, viewMode: 'background' } }}
          saveSettings={vi.fn(async () => {})}
          terminal={ctrl}
          bridge={makeBridgeMock()}
          agentTabs={agentTabs}
          collapseDeferred={true}
          openSettings={vi.fn()}
          isMac={true}
          terminalFactory={() => adapter}
        />,
      ),
    );

    expect(host.querySelector('[data-testid="terminal-agent-tabs-status"]')?.textContent).toBe(
      '에이전트 탭 3 / 6 (쉬는 탭 1개 비움)',
    );
    expect(host.querySelector('[data-testid="terminal-collapse-notice"]')?.textContent).toContain(
      '다른 탭으로 이동하면 자동으로 접힙니다',
    );

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="terminal-cleanup-tabs"]')!.click();
    });
    expect(agentTabs.cleanup).toHaveBeenCalledTimes(1);

    // Hide collapse notice when in view mode or when collapse is no longer deferred
    act(() =>
      root.render(
        <TerminalTab
          active={true}
          settings={{ ...DEFAULT_SETTINGS, sessionScreen: false, terminal: { enabled: true, viewMode: 'view' } }}
          saveSettings={vi.fn(async () => {})}
          terminal={ctrl}
          bridge={makeBridgeMock()}
          agentTabs={makeAgentTabsMock({ ids: [10, 11], count: 2, max: 6, discardedCount: 0 })}
          collapseDeferred={true}
          openSettings={vi.fn()}
          isMac={true}
          terminalFactory={() => adapter}
        />,
      ),
    );
    expect(host.querySelector('[data-testid="terminal-agent-tabs-status"]')?.textContent).toBe('에이전트 탭 2 / 6');
    expect(host.querySelector('[data-testid="terminal-collapse-notice"]')).toBeNull();
  });

  it('asks clean up vs keep (with remember option) on Stop when agent tabs exist, and honors remembered policy', async () => {
    const adapter = makeFakeAdapter(80, 24);
    const baseSession = { session_id: 's1', workspace_id: 'w-assist', agent: 'claude', activity: 'busy' as const };

    // 1) Ask policy -> choose cleanup + remember
    const { ctrl: ctrl1 } = makeTerminalMock({ session: baseSession, activity: 'busy' });
    const agentTabs1 = makeAgentTabsMock({ ids: [10, 11], count: 2, max: 6, discardedCount: 0 });
    const saveSettings1 = vi.fn(async () => {});

    act(() =>
      root.render(
        <TerminalTab
          active={true}
          settings={{ ...DEFAULT_SETTINGS, sessionScreen: false, terminal: { enabled: true, closeTabsOnStop: 'ask' } }}
          saveSettings={saveSettings1}
          terminal={ctrl1}
          bridge={makeBridgeMock()}
          agentTabs={agentTabs1}
          openSettings={vi.fn()}
          isMac={true}
          terminalFactory={() => adapter}
        />,
      ),
    );

    act(() => {
      host.querySelector<HTMLButtonElement>('[data-testid="terminal-stop"]')!.click();
    });
    expect(ctrl1.stopSession).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="terminal-stop-cleanup-prompt"]')).not.toBeNull();

    // Check remember and click clean up
    act(() => {
      host.querySelector<HTMLInputElement>('[data-testid="terminal-stop-remember"]')!.click();
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="terminal-stop-cleanup"]')!.click();
    });
    expect(saveSettings1).toHaveBeenCalledWith(
      expect.objectContaining({ terminal: expect.objectContaining({ closeTabsOnStop: 'cleanup' }) }),
    );
    expect(agentTabs1.cleanup).toHaveBeenCalledTimes(1);
    expect(ctrl1.stopSession).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-testid="terminal-stop-cleanup-prompt"]')).toBeNull();

    // 2) Ask policy -> choose keep + remember
    const { ctrl: ctrl2 } = makeTerminalMock({ session: baseSession, activity: 'busy' });
    const agentTabs2 = makeAgentTabsMock({ ids: [10], count: 1, max: 6, discardedCount: 0 });
    const saveSettings2 = vi.fn(async () => {});
    act(() =>
      root.render(
        <TerminalTab
          active={true}
          settings={{ ...DEFAULT_SETTINGS, sessionScreen: false, terminal: { enabled: true } }}
          saveSettings={saveSettings2}
          terminal={ctrl2}
          bridge={makeBridgeMock()}
          agentTabs={agentTabs2}
          openSettings={vi.fn()}
          isMac={true}
          terminalFactory={() => adapter}
        />,
      ),
    );
    act(() => {
      host.querySelector<HTMLButtonElement>('[data-testid="terminal-stop"]')!.click();
    });
    act(() => {
      host.querySelector<HTMLInputElement>('[data-testid="terminal-stop-remember"]')!.click();
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="terminal-stop-keep"]')!.click();
    });
    expect(saveSettings2).toHaveBeenCalledWith(
      expect.objectContaining({ terminal: expect.objectContaining({ closeTabsOnStop: 'keep' }) }),
    );
    expect(agentTabs2.cleanup).not.toHaveBeenCalled();
    expect(ctrl2.stopSession).toHaveBeenCalledTimes(1);

    // 3) Remembered 'cleanup' policy -> confirms once and cleans up
    const { ctrl: ctrl3 } = makeTerminalMock({ session: baseSession, activity: 'busy' });
    const agentTabs3 = makeAgentTabsMock({ ids: [10], count: 1, max: 6, discardedCount: 0 });
    act(() =>
      root.render(
        <TerminalTab
          active={true}
          settings={{ ...DEFAULT_SETTINGS, sessionScreen: false, terminal: { enabled: true, closeTabsOnStop: 'cleanup' } }}
          saveSettings={vi.fn(async () => {})}
          terminal={ctrl3}
          bridge={makeBridgeMock()}
          agentTabs={agentTabs3}
          openSettings={vi.fn()}
          isMac={true}
          terminalFactory={() => adapter}
        />,
      ),
    );
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="terminal-stop"]')!.click();
    });
    expect(host.querySelector('[data-testid="terminal-stop-cleanup-prompt"]')).toBeNull();
    expect(ctrl3.stopSession).not.toHaveBeenCalled();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="terminal-stop-confirm"]')!.click());
    expect(agentTabs3.cleanup).toHaveBeenCalledTimes(1);
    expect(ctrl3.stopSession).toHaveBeenCalledTimes(1);

    // 4) Remembered 'keep' policy -> confirms once and leaves tabs open
    const { ctrl: ctrl4 } = makeTerminalMock({ session: baseSession, activity: 'busy' });
    const agentTabs4 = makeAgentTabsMock({ ids: [10], count: 1, max: 6, discardedCount: 0 });
    act(() =>
      root.render(
        <TerminalTab
          active={true}
          settings={{ ...DEFAULT_SETTINGS, sessionScreen: false, terminal: { enabled: true, closeTabsOnStop: 'keep' } }}
          saveSettings={vi.fn(async () => {})}
          terminal={ctrl4}
          bridge={makeBridgeMock()}
          agentTabs={agentTabs4}
          openSettings={vi.fn()}
          isMac={true}
          terminalFactory={() => adapter}
        />,
      ),
    );
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="terminal-stop"]')!.click();
    });
    expect(host.querySelector('[data-testid="terminal-stop-cleanup-prompt"]')).toBeNull();
    expect(ctrl4.stopSession).not.toHaveBeenCalled();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="terminal-stop-confirm"]')!.click());
    expect(agentTabs4.cleanup).not.toHaveBeenCalled();
    expect(ctrl4.stopSession).toHaveBeenCalledTimes(1);
  });
});
