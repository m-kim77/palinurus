import { t } from '../../../lib/i18n';
import type { WorkspaceInfo, WorkspaceMode } from '../../../lib/native/protocol';
import { workspaceModeHint, workspaceModeLabel } from '../../terminal';
import './workspace-picker.css';

/** The picker's own entry that opens the add form; never a workspace id. */
export const ADD_WORKSPACE = '__add_workspace__';
/** The picker's entry that opens the rights sheet: other folders the CLI may use. */
export const OTHER_FOLDERS = '__other_folders__';

interface PickerProps {
  workspaces: readonly WorkspaceInfo[];
  workspaceId: string;
  onWorkspaceChange: (workspaceId: string) => void;
  /** Opens the add form (the picker's last entry). */
  onAddWorkspace: () => void;
  /** Opens the rights sheet, where other folders are given to the CLI; absent where there is none. */
  onOpenRights?: () => void;
}

/**
 * The workspace as one small folder button: a native select laid over the 📁, so the list, the keyboard and screen readers
 * work as they do everywhere. Its entries are the workspaces (name · mode) and, last, "새 작업 폴더 추가…", which opens the
 * add form. The chosen folder and its mode are named in the mode note beside it (and in the button's label and title).
 */
export function WorkspacePicker({ workspaces, workspaceId, onWorkspaceChange, onAddWorkspace, onOpenRights }: PickerProps) {
  const current = workspaces.find((w) => w.workspace_id === workspaceId);
  const label = current
    ? t(`작업 폴더: ${current.name} (${workspaceModeLabel(current.mode)})`, `Workspace: ${current.name} (${workspaceModeLabel(current.mode)})`)
    : t('작업 폴더', 'Workspace');
  return (
    <label className="ws-pick" title={label} data-mode={current?.mode}>
      <span className="ws-pick-face" aria-hidden>📁<span className="ws-pick-caret">▾</span></span>
      <select
        data-testid="terminal-workspace-select"
        aria-label={label}
        value={workspaceId}
        onChange={(e) => {
          const v = e.target.value;
          if (v === ADD_WORKSPACE) onAddWorkspace();
          else if (v === OTHER_FOLDERS) onOpenRights?.();
          else onWorkspaceChange(v);
        }}
      >
        {workspaces.length === 0 && <option value="">{t('작업 폴더 없음', 'No workspace')}</option>}
        {workspaces.map((ws) => (
          <option key={ws.workspace_id} value={ws.workspace_id}>
            {ws.name} · {workspaceModeLabel(ws.mode)}
          </option>
        ))}
        <option value={ADD_WORKSPACE} data-testid="terminal-add-ws-option">{t('＋ 새 작업 폴더 추가…', '＋ Add a workspace…')}</option>
        {onOpenRights && <option value={OTHER_FOLDERS} data-testid="terminal-other-folders-option">{t('🗂 다른 폴더도 쓰게 하기…', '🗂 Let it use other folders…')}</option>}
      </select>
    </label>
  );
}

/** One short line per mode: what is protected and how tools run. */
function modeSummary(mode: WorkspaceMode): string {
  return mode === 'assistant'
    ? t('비서: 작업 폴더를 OS 수준으로 보호 · 안전한 브라우저 도구는 묻지 않고 실행', 'Assistant: workspace protected by the OS · safe browser tools run without asking')
    : t('개발자: CLI 기본 권한 그대로', 'Developer: the CLI’s own permissions');
}

/** A mode's note: the short line (after the chosen folder's name, when given), with the full description folded under it. */
export function ModeNote({ mode, testId, folderName }: { mode: WorkspaceMode; testId: string; folderName?: string }) {
  return (
    <details className="ws-mode-note" data-testid={testId} data-mode={mode}>
      <summary>
        {folderName && <b className="ws-mode-folder">{folderName}</b>}
        {modeSummary(mode)}
      </summary>
      <p>{workspaceModeHint(mode)}</p>
    </details>
  );
}

interface ModeChipProps {
  mode: WorkspaceMode;
  folderName: string;
  open: boolean;
  detailId: string;
  disabled?: boolean;
  onToggle: () => void;
}

/** The chosen folder and its mode in a few words; a click unfolds what the mode protects and how tools run. */
export function ModeChip({ mode, folderName, open, detailId, disabled, onToggle }: ModeChipProps) {
  return (
    <button
      type="button"
      className="ws-mode-chip"
      data-testid="terminal-workspace-mode-hint"
      data-mode={mode}
      aria-expanded={open}
      aria-controls={open ? detailId : undefined}
      title={workspaceModeHint(mode)}
      disabled={disabled}
      onClick={onToggle}
    >
      <span className="ell">{folderName}</span>
      <span className="ws-mode-badge">{workspaceModeLabel(mode)}</span>
      <span aria-hidden className="ws-mode-i">ⓘ</span>
    </button>
  );
}
