// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import type { WorkspaceInfo } from '../../src/lib/native/protocol';
import { TerminalStartForm } from '../../src/sidepanel/components/terminal-tab/TerminalStartForm';
import { ADD_WORKSPACE, OTHER_FOLDERS } from '../../src/sidepanel/components/terminal-tab/WorkspacePicker';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const WS: WorkspaceInfo[] = [
  { workspace_id: 'w-asst', mode: 'assistant', name: '비서 폴더', last_used: '2026-12-14T01:00:00Z' },
  { workspace_id: 'w-dev', mode: 'developer', name: 'palinurus', last_used: '2026-12-14T01:00:00Z' },
];

describe('the start form’s workspace: a small folder button and one mode note', () => {
  let host: HTMLDivElement;
  let root: Root;
  const onWorkspaceChange = vi.fn();
  const onToggleAddForm = vi.fn();
  const q = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const render = (over: Partial<Parameters<typeof TerminalStartForm>[0]> = {}) =>
    act(() =>
      root.render(
        <TerminalStartForm
          workspaces={WS} workspaceId="w-asst" activeWorkspace={WS[0]} onWorkspaceChange={onWorkspaceChange}
          addingWorkspace={false} addFormOpen={false} onToggleAddForm={onToggleAddForm} newName="" onNewNameChange={vi.fn()}
          newMode="assistant" onNewModeChange={vi.fn()} onAddWorkspace={vi.fn()}
          agents={[{ id: 'claude', name: 'Claude Code', tier: 'full' }]} agentId="claude" agentUnsupported={false} onAgentChange={vi.fn()}
          accounts={[]} accountId="default:claude" onAccountChange={vi.fn()} effort="" onEffortChange={vi.fn()}
          viewMode="background" onViewModeChange={vi.fn()} starting={false} atSessionCap={false} startNeedsConfirmSetting={false}
          confirmRequired={false} onOpenConfirmSettings={vi.fn()} onStart={vi.fn()} showProject={false} projectName={undefined}
          folderCount={0} agentName="Claude Code" onOpenRights={vi.fn()}
          {...over}
        />,
      ),
    );
  const pick = (value: string) => {
    const select = q('terminal-workspace-select') as HTMLSelectElement;
    act(() => {
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
  };

  beforeEach(() => {
    setLang('ko');
    onWorkspaceChange.mockReset();
    onToggleAddForm.mockReset();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('is a folder button on the agent row that names the chosen folder and its mode', () => {
    render();
    const select = q('terminal-workspace-select') as HTMLSelectElement;
    expect(select.closest('.terminal-setup-row')!.contains(q('terminal-agent-select'))).toBe(true);
    expect(select.closest('.ws-pick')!.textContent).toContain('📁');
    expect(select.getAttribute('aria-label')).toBe('작업 폴더: 비서 폴더 (비서)');
    expect([...select.options].map((o) => o.textContent)).toEqual(['비서 폴더 · 비서', 'palinurus · 개발자', '＋ 새 작업 폴더 추가…']);
  });

  it('picks another folder, or opens the add form from its last entry without changing the folder', () => {
    render();
    pick('w-dev');
    expect(onWorkspaceChange).toHaveBeenCalledWith('w-dev');
    pick(ADD_WORKSPACE);
    expect(onToggleAddForm).toHaveBeenCalledTimes(1);
    expect(onWorkspaceChange).toHaveBeenCalledTimes(1);
  });

  it('puts the folder, its mode, the project, the CLI, ⚙ and Start on one bar; no long text stays on screen', () => {
    render({ showProject: true, projectName: 'shop', folderCount: 1 });
    const bar = q('terminal-workspace-select')!.closest('.terminal-setup-row')!;
    for (const id of ['terminal-workspace-mode-hint', 'cli-project-open', 'terminal-agent-select', 'terminal-start-options', 'terminal-start']) {
      expect(bar.contains(q(id))).toBe(true);
    }
    expect(q('terminal-workspace-mode-hint')!.textContent).toContain('비서 폴더');
    expect(q('terminal-workspace-mode-hint')!.textContent).toContain('비서');
    expect(q('terminal-workspace-mode-detail')).toBeNull();
    expect(q('terminal-view-mode-hint')).toBeNull();
    expect(host.textContent).not.toContain('운영체제 수준으로 보호');
  });

  it('the mode chip unfolds what the mode protects and how tools run, and folds it again', () => {
    render();
    const chip = q('terminal-workspace-mode-hint')!;
    expect(chip.getAttribute('aria-expanded')).toBe('false');
    expect(chip.title).toContain('운영체제 수준으로 보호');
    act(() => chip.click());
    expect(chip.getAttribute('aria-expanded')).toBe('true');
    const detail = q('terminal-workspace-mode-detail')!;
    expect(chip.getAttribute('aria-controls')).toBe(detail.id);
    expect(detail.textContent).toContain('운영체제 수준으로 보호');
    expect(detail.textContent).toContain('실험 등급');
    act(() => chip.click());
    expect(q('terminal-workspace-mode-detail')).toBeNull();
  });

  it('thinking depth and view mode are behind ⚙, which shows a chosen depth', () => {
    render({ effort: 'high', agents: [{ id: 'codex', name: 'Codex', tier: 'full' }], agentId: 'codex' });
    const options = q('terminal-start-options')!;
    expect(options.textContent).toBe('⚙ high');
    expect(q('terminal-tab-view-mode')).toBeNull();
    act(() => options.click());
    expect(options.getAttribute('aria-expanded')).toBe('true');
    expect((q('terminal-effort-select') as HTMLSelectElement).value).toBe('high');
    expect(q('terminal-tab-view-mode')).not.toBeNull();
    expect(q('terminal-view-mode-hint')!.textContent).toContain('접힌 그룹');
  });

  it('with the add form open, the mode description shows once (the new folder’s), and its cancel closes the form', () => {
    render({ addFormOpen: true });
    expect(host.querySelectorAll('.ws-mode-note')).toHaveLength(1);
    expect(q('terminal-workspace-mode-detail')).toBeNull();
    expect((q('terminal-workspace-mode-hint') as HTMLButtonElement).disabled).toBe(true);
    expect(q('terminal-add-ws-mode-hint')).not.toBeNull();
    expect(q('terminal-tab-ws-name')).not.toBeNull();
    expect(q('terminal-tab-ws-mode')).not.toBeNull();
    act(() => q('terminal-add-ws-cancel')!.click());
    expect(onToggleAddForm).toHaveBeenCalledTimes(1);
  });

  it('with no project there is no project chip; other folders are offered from the 📁 menu', () => {
    const onOpenRights = vi.fn();
    render({ showProject: true, onOpenRights });
    expect(q('cli-project-open')).toBeNull();
    pick(OTHER_FOLDERS);
    expect(onOpenRights).toHaveBeenCalledTimes(1);
    expect(onWorkspaceChange).not.toHaveBeenCalled();
  });

  it('keeps network permissions out of the workspace picker', () => {
    render({});
    expect(q('terminal-mode-internet')).toBeNull();
    render({ activeWorkspace: WS[1], workspaceId: 'w-dev' });
    expect(q('terminal-mode-internet')).toBeNull();
  });

  it('on a new-session tab the CLI picked in ＋ is named, with no second choice of CLI or account', () => {
    render({ fixedAgent: { name: 'Claude Code', accountName: 'work' }, accounts: [{ id: 'work', name: 'work' }] });
    expect(q('terminal-fixed-agent')!.textContent).toBe('Claude Code · work');
    expect(q('terminal-agent-select')).toBeNull();
    expect(q('terminal-account-select')).toBeNull();
  });

  it('a CLI that cannot run in this mode is still said plainly, as an alert', () => {
    render({ agentUnsupported: true, agentId: '' });
    const alert = q('terminal-agent-unsupported')!;
    expect(alert.getAttribute('role')).toBe('alert');
    expect(alert.textContent).toContain('이 CLI는 비서 모드를 지원하지 않습니다');
    expect(alert.textContent).toContain('개발자 모드 폴더');
  });
});
