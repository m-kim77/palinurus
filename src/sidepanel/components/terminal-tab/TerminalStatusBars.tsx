import { t } from '../../../lib/i18n';
import type { WorkspaceInfo } from '../../../lib/native/protocol';

interface StatusBarProps {
  /** Whether a session runs. */
  running: boolean;
  activity: string | null | undefined;
  label: string;
  activeWorkspace: WorkspaceInfo | undefined;
  onOpenFolder: (workspaceId: string) => void;
  onStop: () => void;
}

/** The classic terminal tab's status bar (the session screen off): activity, what runs where, Open folder and Stop. */
export function TerminalStatusBar({ running, activity, label, activeWorkspace, onOpenFolder, onStop }: StatusBarProps) {
  return (
    <div className="terminal-status-bar" data-testid="terminal-status-bar">
      <span
        className={`terminal-activity-dot ${running ? (activity ?? 'busy') : 'off'}`}
        data-testid="terminal-activity"
        data-state={running ? (activity ?? 'busy') : 'off'}
        title={
          !running
            ? t('대기 중', 'Ready')
            : activity === 'idle'
              ? t('조용함 (출력 없음 30초)', 'Idle (no output for 30s)')
              : t('작업 중', 'Busy')
        }
      />
      <span className="terminal-status-text ell grow">{label}</span>
      {activeWorkspace && (
        <button
          className="ghost small-btn"
          data-testid="terminal-open-folder"
          onClick={() => onOpenFolder(activeWorkspace.workspace_id)}
          title={t('Finder에서 작업 폴더 열기', 'Open workspace folder in Finder')}
        >
          {t('폴더 열기', 'Open folder')}
        </button>
      )}
      {running && (
        <button className="danger small-btn" data-testid="terminal-stop" onClick={onStop}>
          {t('끝내기', 'Stop')}
        </button>
      )}
    </div>
  );
}

interface AgentTabsBarProps {
  statusText: string;
  cleaningUp: boolean;
  agentTabCount: number;
  onCleanup: () => void;
}

/** How many tabs the agent has open, and the button that cleans them up. */
export function TerminalAgentTabsBar({ statusText, cleaningUp, agentTabCount, onCleanup }: AgentTabsBarProps) {
  return (
    <div className="terminal-tabs-bar" data-testid="terminal-tabs-bar">
      <span className="small muted grow ell" data-testid="terminal-agent-tabs-status">
        {statusText}
      </span>
      <button className="ghost small-btn" data-testid="terminal-cleanup-tabs" disabled={cleaningUp || agentTabCount === 0} onClick={onCleanup}>
        {t('에이전트 탭 정리', 'Clean up agent tabs')}
      </button>
    </div>
  );
}
