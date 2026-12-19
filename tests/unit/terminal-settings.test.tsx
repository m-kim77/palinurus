// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { DEFAULT_SETTINGS, type Settings } from '../../src/lib/settings-store';
import { HELPER_INSTALL_CMD, type TerminalController } from '../../src/sidepanel/terminal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const requestPerm = vi.fn<() => Promise<boolean>>();
const removePerm = vi.fn<() => Promise<boolean>>();
const containsPerm = vi.fn<() => Promise<boolean>>();

vi.stubGlobal('chrome', {
  runtime: { getManifest: () => ({ version: '0.1.3' }) },
  permissions: {
    request: requestPerm,
    remove: removePerm,
    contains: containsPerm,
  },
});

const { TerminalSection } = await import('../../src/sidepanel/components/settings/TerminalSection');

function makeTerminalMock(overrides: Partial<TerminalController> = {}): TerminalController {
  return {
    connectionState: 'disconnected',
    workspaces: [],
    workspacesLoaded: false,
    session: null,
    sessions: [],
    endedSessions: [],
    selectedSessionId: null,
    waitingSessionIds: [],
    limits: {},
    activity: null,
    task: null,
    exited: null,
    selectSession: vi.fn(),
    dismissEnded: vi.fn(),
    attachImage: vi.fn(async () => ''),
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
    subscribeOutput: vi.fn(() => () => {}),
    clearError: vi.fn(), pickFolder: vi.fn(async () => null), confirmProtection: vi.fn(), dismissProtection: vi.fn(), reportAccount: vi.fn(),
    ...overrides,
  };
}

describe('TerminalSection (Settings -> Terminal Beta)', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    setLang('ko');
    requestPerm.mockReset();
    removePerm.mockReset();
    containsPerm.mockReset();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('requests nativeMessaging permission when toggled on, stays off when denied, and revokes when toggled off', async () => {
    let current: Settings = { ...DEFAULT_SETTINGS };
    const save = vi.fn(async (next: Settings) => {
      current = next;
    });
    const terminal = makeTerminalMock();

    const render = () =>
      act(() => root.render(<TerminalSection settings={current} save={save} terminal={terminal} isMac={true} />));

    render();
    const toggle = () => host.querySelector<HTMLInputElement>('[data-testid="terminal-enabled"]')!;

    // Denied permission -> does not enable or connect
    requestPerm.mockResolvedValueOnce(false);
    await act(async () => {
      toggle().click();
    });
    expect(requestPerm).toHaveBeenCalledWith({ permissions: ['nativeMessaging'] });
    expect(terminal.connect).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="terminal-permission-error"]')).not.toBeNull();

    // Granted permission -> enables and connects
    requestPerm.mockResolvedValueOnce(true);
    await act(async () => {
      toggle().click();
    });
    expect(requestPerm).toHaveBeenCalledTimes(2);
    expect(terminal.connect).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ terminal: expect.objectContaining({ enabled: true }) }));

    // Re-render with enabled: true, then toggle off -> revokes permission and disconnects
    render();
    removePerm.mockResolvedValueOnce(true);
    await act(async () => {
      toggle().click();
    });
    expect(removePerm).toHaveBeenCalledWith({ permissions: ['nativeMessaging'] });
    expect(terminal.disconnect).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ terminal: expect.objectContaining({ enabled: false }) }));
  });

  it('explains the risk next to the switch before the terminal is turned on, in both languages', () => {
    const terminal = makeTerminalMock();
    act(() => root.render(<TerminalSection settings={{ ...DEFAULT_SETTINGS }} save={vi.fn()} terminal={terminal} isMac={true} />));
    const ko = host.querySelector('[data-testid="terminal-risk-note"]');
    expect(ko?.textContent).toContain('셸 명령');
    expect(ko?.textContent).toContain('장악');
    setLang('en');
    act(() => root.render(<TerminalSection settings={{ ...DEFAULT_SETTINGS }} save={vi.fn()} terminal={terminal} isMac={true} />));
    expect(host.querySelector('[data-testid="terminal-risk-note"]')?.textContent).toContain('shell commands');
    expect(host.querySelector('[data-testid="terminal-risk-note"]')?.textContent).toContain('took over this extension');
  });

  const WS_DEV = { workspace_id: 'wd', name: 'Dev', mode: 'developer' as const, last_used: '' };
  const WS_ASSIST = { workspace_id: 'wa', name: 'Home', mode: 'assistant' as const, last_used: '' };

  function renderWorkspaces(terminal: TerminalController) {
    const settings = { ...DEFAULT_SETTINGS, terminal: { enabled: true } };
    act(() => root.render(<TerminalSection settings={settings} save={vi.fn()} terminal={terminal} isMac={true} />));
  }
  const clickTestId = (id: string) => act(() => host.querySelector<HTMLElement>(`[data-testid="${id}"]`)!.click());

  it('removes a developer workspace keeping its records unless the checkbox is ticked', () => {
    const terminal = makeTerminalMock({ connectionState: 'connected', workspaces: [WS_DEV] });
    renderWorkspaces(terminal);
    clickTestId('terminal-ws-remove-wd');
    const box = host.querySelector<HTMLInputElement>('[data-testid="terminal-ws-delete-data"]')!;
    expect(box.checked).toBe(false);
    clickTestId('terminal-ws-edit-submit');
    expect(terminal.removeWorkspace).toHaveBeenLastCalledWith('wd', false);

    clickTestId('terminal-ws-remove-wd');
    clickTestId('terminal-ws-delete-data');
    clickTestId('terminal-ws-edit-submit');
    expect(terminal.removeWorkspace).toHaveBeenLastCalledWith('wd', true);
  });

  it('shows no checkbox for an assistant workspace, only a hint that its records stay in the folder', () => {
    const terminal = makeTerminalMock({ connectionState: 'connected', workspaces: [WS_ASSIST] });
    renderWorkspaces(terminal);
    clickTestId('terminal-ws-remove-wa');
    expect(host.querySelector('[data-testid="terminal-ws-delete-data"]')).toBeNull();
    expect(host.textContent).toContain('memory/, tasks/');
    clickTestId('terminal-ws-edit-submit');
    expect(terminal.removeWorkspace).toHaveBeenLastCalledWith('wa', false);
  });

  it('says the running session keeps running when its own workspace is removed', () => {
    const session = { session_id: 's', workspace_id: 'wd', agent: 'claude' };
    renderWorkspaces(makeTerminalMock({ connectionState: 'connected', workspaces: [WS_DEV, WS_ASSIST], session }));
    clickTestId('terminal-ws-remove-wa');
    expect(host.textContent).not.toContain('이 작업 공간에서 실행 중인 세션은 계속 실행됩니다.');
    clickTestId('terminal-ws-remove-wd');
    expect(host.textContent).toContain('이 작업 공간에서 실행 중인 세션은 계속 실행됩니다.');
  });

  it('keeps a running session until turning off Terminal is confirmed', async () => {
    const settings = { ...DEFAULT_SETTINGS, terminal: { enabled: true } };
    const terminal = makeTerminalMock({
      connectionState: 'connected', session: { session_id: 's', workspace_id: 'w', agent: 'claude' },
    });
    const save = vi.fn();
    act(() => root.render(<TerminalSection settings={settings} save={save} terminal={terminal} isMac={true} />));
    const toggle = host.querySelector<HTMLInputElement>('[data-testid="terminal-enabled"]')!;
    const prompt = () => host.querySelector('[role="alertdialog"]')!;
    act(() => toggle.click());
    expect(prompt().textContent).toContain('실행 중인 세션이 끝납니다');
    act(() => prompt().querySelectorAll('button')[1].click());
    expect(removePerm).not.toHaveBeenCalled();
    expect(terminal.disconnect).not.toHaveBeenCalled();

    act(() => toggle.click());
    removePerm.mockResolvedValueOnce(true);
    await act(async () => prompt().querySelector('button')!.click());
    expect(terminal.disconnect).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ terminal: { enabled: false } }));
  });

  it('shows install.sh one-liner when helper is not connected', () => {
    const settings: Settings = { ...DEFAULT_SETTINGS, terminal: { enabled: true } };
    const terminal = makeTerminalMock({ connectionState: 'not_installed' });

    act(() => root.render(<TerminalSection settings={settings} save={vi.fn()} terminal={terminal} isMac={true} />));

    const cmd = host.querySelector('[data-testid="terminal-install-cmd"]');
    expect(cmd?.textContent).toBe(HELPER_INSTALL_CMD);
    act(() => {
      host.querySelector<HTMLButtonElement>('[data-testid="terminal-reconnect"]')!.click();
    });
    expect(terminal.connect).toHaveBeenCalledTimes(1);
  });

  it('shows helper version, detected agents, workspaces, and saves default agent and view mode', () => {
    const save = vi.fn();
    const settings: Settings = { ...DEFAULT_SETTINGS, terminal: { enabled: true, viewMode: 'background' } };
    const terminal = makeTerminalMock({
      connectionState: 'connected',
      hello: {
        type: 'hello',
        version: '0.1.3',
        os: 'darwin',
        agents: [
          { id: 'claude', name: 'Claude Code', version: '1.2.3', tier: 'full' },
          { id: 'codex', name: 'Codex', version: '0.4.0', tier: 'experimental' },
        ],
      },
      workspaces: [
        { workspace_id: 'w1', mode: 'assistant', name: '이사 준비', last_used: '2026-12-14T00:00:00Z' },
        { workspace_id: 'w2', mode: 'developer', name: 'palinurus', last_used: '2026-12-14T01:00:00Z' },
      ],
      workspacesLoaded: true,
    });

    act(() => root.render(<TerminalSection settings={settings} save={save} terminal={terminal} isMac={true} />));

    expect(host.querySelector('[data-testid="terminal-helper-status"]')?.textContent).toContain('0.1.3');
    const personal = host.querySelector<HTMLInputElement>('[data-testid="terminal-personal-w2"]')!;
    expect(personal.checked).toBe(false);
    act(() => personal.click());
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ terminal: expect.objectContaining({ personalWorkspaces: ['w2'] }) }));
    const agentsText = host.querySelector('[data-testid="terminal-detected-agents"]')?.textContent ?? '';
    expect(agentsText).toContain('Claude Code');
    expect(agentsText).toContain('완전');
    expect(agentsText).toContain('Codex');
    expect(agentsText).toContain('실험');

    // Open folder button sends open_folder
    act(() => {
      host.querySelector<HTMLButtonElement>('[data-testid="terminal-open-folder-w1"]')!.click();
    });
    expect(terminal.openFolder).toHaveBeenCalledWith('w1');

    // Add workspace form sends add_workspace
    const nameInput = host.querySelector<HTMLInputElement>('[data-testid="terminal-ws-name"]')!;
    const modeSelect = host.querySelector<HTMLSelectElement>('[data-testid="terminal-ws-mode"]')!;
    const setNativeValue = (el: HTMLInputElement | HTMLSelectElement, val: string) => {
      const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    act(() => {
      setNativeValue(nameInput, '새 작업');
      setNativeValue(modeSelect, 'developer');
    });
    act(() => {
      host.querySelector<HTMLButtonElement>('[data-testid="terminal-ws-add"]')!.click();
    });
    expect(terminal.addWorkspace).toHaveBeenCalledWith('developer', '새 작업');

    // Change default agent and view mode
    const agentSelect = host.querySelector<HTMLSelectElement>('[data-testid="terminal-default-agent"]')!;
    act(() => {
      setNativeValue(agentSelect, 'claude');
    });
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ terminal: expect.objectContaining({ defaultAgent: 'claude' }) }));

    const viewSelect = host.querySelector<HTMLSelectElement>('[data-testid="terminal-view-mode"]')!;
    act(() => {
      setNativeValue(viewSelect, 'view');
    });
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ terminal: expect.objectContaining({ viewMode: 'view' }) }));

    const closeTabsSelect = host.querySelector<HTMLSelectElement>('[data-testid="terminal-close-tabs-policy"]')!;
    act(() => {
      setNativeValue(closeTabsSelect, 'cleanup');
    });
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ terminal: expect.objectContaining({ closeTabsOnStop: 'cleanup' }) }));
  });

  it('shows a readable notice on version_mismatch without breaking helper status or workspaces', () => {
    const settings: Settings = { ...DEFAULT_SETTINGS, terminal: { enabled: true } };
    const terminal = makeTerminalMock({
      connectionState: 'connected',
      hello: {
        type: 'hello',
        version: '0.1.2',
        os: 'darwin',
        agents: [{ id: 'claude', name: 'Claude Code', tier: 'full' }],
      },
      workspaces: [{ workspace_id: 'w1', mode: 'assistant', name: 'Personal', last_used: '' }],
      workspacesLoaded: true,
      versionMismatch: 'extension 0.1.2 differs from helper 0.1.3',
    });

    act(() => root.render(<TerminalSection settings={settings} save={vi.fn()} terminal={terminal} isMac={true} />));

    const notice = host.querySelector('[data-testid="terminal-version-mismatch"]');
    expect(notice).not.toBeNull();
    expect(notice?.textContent).toContain('확장 0.1.3 · 헬퍼 0.1.2');
    expect(notice?.textContent).toContain(HELPER_INSTALL_CMD);
    // Agents and workspaces are still shown and usable
    expect(host.querySelector('[data-testid="terminal-detected-agents"]')?.textContent).toContain('Claude Code');
    expect(host.querySelectorAll('[data-testid="terminal-workspace-row"]')).toHaveLength(1);
  });
});
