import type { AccountCli } from '../../../lib/accounts';
import { t } from '../../../lib/i18n';
import { AGENT_EFFORT_LEVELS, type DetectedAgent, type WorkspaceInfo, type WorkspaceMode } from '../../../lib/native/protocol';
import type { TerminalViewMode } from '../../../lib/settings';
import { CliProjectRow } from '../../sessions/CliProjectRow';
import { defaultAccountId, totalLimitReason } from '../../sessions/newSessionCandidates';
import { useId, useState } from 'react';
import { agentModeUnsupportedMessage, agentTierLabel, terminalViewModeHint, workspaceModeHint } from '../../terminal';
import { ModeChip, ModeNote, WorkspacePicker } from './WorkspacePicker';

interface AccountChoice {
  id: string;
  name: string;
}

interface Props {
  // The workspace and its add form.
  workspaces: readonly WorkspaceInfo[];
  workspaceId: string;
  activeWorkspace: WorkspaceInfo | undefined;
  onWorkspaceChange: (workspaceId: string) => void;
  addingWorkspace: boolean;
  addFormOpen: boolean;
  onToggleAddForm: () => void;
  newName: string;
  onNewNameChange: (name: string) => void;
  newMode: WorkspaceMode;
  onNewModeChange: (mode: WorkspaceMode) => void;
  onAddWorkspace: () => void;
  // The agent, its account and thinking depth.
  agents: readonly DetectedAgent[];
  agentId: string;
  /** The chosen CLI does not support the workspace's mode. */
  agentUnsupported: boolean;
  onAgentChange: (agentId: string) => void;
  /** A new-session tab: the CLI and account were picked in ＋, so they are named here, not chosen again. */
  fixedAgent?: { name: string; accountName?: string };
  accounts: readonly AccountChoice[];
  accountId: string;
  onAccountChange: (accountId: string) => void;
  effort: string;
  onEffortChange: (level: string) => void;
  viewMode: TerminalViewMode;
  onViewModeChange: (mode: TerminalViewMode) => void;
  // Starting.
  starting: boolean;
  atSessionCap: boolean;
  /** Assistant mode needs the risky-action confirmations on. */
  startNeedsConfirmSetting: boolean;
  /** Same, for the ended session's workspace (a resume). */
  confirmRequired: boolean;
  onOpenConfirmSettings: () => void;
  onStart: () => void;
  /** Shown while a session runs and the form is open for another one. */
  onCancelNew?: () => void;
  // The session screen's project row.
  showProject: boolean;
  projectName: string | undefined;
  folderCount: number;
  agentName: string;
  onOpenRights: () => void;
}

/**
 * The start form as one bar: the folder button, the folder and its mode (its description unfolds), the project and its rights,
 * the CLI and account, the start options (thinking depth, view mode) behind ⚙, Start and Cancel. Warnings show only when they apply.
 */
export function TerminalStartForm(p: Props) {
  const effortLevels = AGENT_EFFORT_LEVELS[p.agentId] ?? [];
  // The mode's full description and the start options unfold below the one-line bar; nothing long stays on screen.
  const [modeOpen, setModeOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const uid = useId();
  const modeDetailId = `${uid}-mode`;
  const optionsId = `${uid}-options`;
  return (
    <div className="terminal-setup" data-testid="terminal-setup">
      {p.confirmRequired && (
        <div className="warn-box" role="alert" data-testid="terminal-confirm-required">
          {t('비서 모드를 시작하거나 이어서 하려면 설정에서 위험한 동작 확인을 켜세요.', 'Enable risky action confirmations in Settings before starting or resuming assistant mode.')}
          <button className="ghost small-btn" onClick={p.onOpenConfirmSettings}>{t('확인 설정', 'Confirmation settings')}</button>
        </div>
      )}
      <div className="terminal-setup-row ws-start-row">
        <WorkspacePicker
          workspaces={p.workspaces}
          workspaceId={p.workspaceId}
          onWorkspaceChange={p.onWorkspaceChange}
          onAddWorkspace={() => !p.addFormOpen && p.onToggleAddForm()}
          onOpenRights={p.showProject ? p.onOpenRights : undefined}
        />
        {p.activeWorkspace && (
          <ModeChip mode={p.activeWorkspace.mode} folderName={p.activeWorkspace.name} open={modeOpen && !p.addFormOpen} detailId={modeDetailId}
            disabled={p.addFormOpen} onToggle={() => setModeOpen((v) => !v)} />
        )}
        {/* Other folders the CLI may use: a chip once there are some; else the 📁 menu offers them. */}
        {p.showProject && p.projectName !== undefined && (
          <CliProjectRow compact inline known projectName={p.projectName} folderCount={p.folderCount} agentName={p.agentName} onOpen={p.onOpenRights} />
        )}
        {p.fixedAgent ? (
          <span className="ws-cli-name ell" data-testid="terminal-fixed-agent">
            {p.fixedAgent.name}
            {p.fixedAgent.accountName && <span className="ws-cli-account"> · {p.fixedAgent.accountName}</span>}
          </span>
        ) : (
          <>
        <select
              className="grow"
              data-testid="terminal-agent-select"
              aria-label={t('에이전트', 'Agent')}
              value={p.agentId}
              disabled={p.agents.length === 0}
              onChange={(e) => p.onAgentChange(e.target.value)}
            >
              {p.agents.length === 0 ? (
                <option value="">
                  {p.activeWorkspace
                    ? t('이 모드에서 쓸 수 있는 에이전트가 없습니다', 'No compatible agent found for this mode')
                    : t('먼저 작업 공간을 고르세요', 'Select a workspace first')}
                </option>
              ) : (
                <>
                  {p.agentId === '' && <option value="">{t('에이전트를 고르세요', 'Choose an agent')}</option>}
                  {p.agents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.name ?? agent.id} ({agentTierLabel(agent.tier)})
                  </option>
                  ))}
                </>
              )}
            </select>
            {p.accounts.length > 0 && (
              <select
                data-testid="terminal-account-select"
                aria-label={t('계정', 'Account')}
                value={p.accountId}
                onChange={(e) => p.onAccountChange(e.target.value)}
              >
                <option value={defaultAccountId(p.agentId as AccountCli)}>{t('기본 계정', 'Default account')}</option>
                {p.accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            )}
          </>
        )}
        <div className="ws-actions">
          <button
            type="button"
            className={`ghost small-btn ws-options-btn${p.effort ? ' set' : ''}`}
            data-testid="terminal-start-options"
            aria-expanded={optionsOpen}
            aria-controls={optionsId}
            aria-label={t('시작 옵션: 생각 깊이와 보기 방식', 'Start options: thinking depth and view mode')}
            title={t('생각 깊이와 보기 방식', 'Thinking depth and view mode')}
            onClick={() => setOptionsOpen((v) => !v)}
          >
            ⚙{p.effort ? ` ${p.effort}` : ''}
          </button>
          <button
            className="small-btn"
            data-testid="terminal-start"
            disabled={p.starting || p.atSessionCap || !p.workspaceId || !p.agentId || p.startNeedsConfirmSetting}
            onClick={p.onStart}
          >
            {p.starting ? t('시작 중…', 'Starting…') : t('시작', 'Start')}
          </button>
          {p.onCancelNew && (
            <button className="ghost small-btn" data-testid="terminal-new-cancel" onClick={p.onCancelNew}>
              {t('취소', 'Cancel')}
            </button>
          )}
        </div>
      </div>
      {modeOpen && !p.addFormOpen && p.activeWorkspace && (
        <p className="ws-mode-detail" id={modeDetailId} data-testid="terminal-workspace-mode-detail">{workspaceModeHint(p.activeWorkspace.mode)}</p>
      )}
      {optionsOpen && (
        <div className="terminal-setup-row ws-options" id={optionsId} data-testid="terminal-start-options-panel">
        {effortLevels.length > 0 && (
            <select
              data-testid="terminal-effort-select"
              aria-label={t('생각 깊이', 'Thinking depth')}
              title={t('시작할 때 정합니다. 다음 시작부터 적용됩니다.', 'Set at start.')}
              value={effortLevels.some((l) => l === p.effort) ? p.effort : ''}
              onChange={(e) => p.onEffortChange(e.target.value)}
            >
              <option value="">{t('생각 깊이: CLI 기본값', 'Depth: CLI default')}</option>
              {effortLevels.map((level) => (
                <option key={level} value={level}>
                  {level}
                </option>
              ))}
            </select>
          )}
          <select
            data-testid="terminal-tab-view-mode"
            aria-label={t('보기 방식', 'View mode')}
            value={p.viewMode}
            onChange={(e) => p.onViewModeChange(e.target.value as TerminalViewMode)}
          >
            <option value="background">{t('백그라운드', 'Background')}</option>
            <option value="view">{t('보기', 'View')}</option>
          </select>
          <small className="hint ell" data-testid="terminal-view-mode-hint">{terminalViewModeHint(p.viewMode)}</small>
        </div>
      )}
      {p.agentUnsupported && (
        <small className="hint ws-unsupported" role="alert" data-testid="terminal-agent-unsupported">
          ⚠ {agentModeUnsupportedMessage()}
          <span className="ws-unsupported-how"> · {t('📁에서 개발자 모드 폴더를 고르면 시작할 수 있습니다', 'Pick a developer-mode folder from 📁 to start it')}</span>
        </small>
      )}
      {p.addFormOpen && (
        <form className="terminal-workspace-form" data-testid="terminal-add-ws-form"
          onSubmit={e => { e.preventDefault(); p.onAddWorkspace(); }}>
          <input
            className="grow"
            type="text"
            data-testid="terminal-tab-ws-name"
            value={p.newName}
            onChange={(e) => p.onNewNameChange(e.target.value)}
            aria-label={t('작업 공간 이름', 'Workspace name')}
            placeholder={t('작업 공간 이름 (선택 사항)', 'Workspace name (optional)')}
            disabled={p.addingWorkspace}
          />
          <div className="terminal-setup-row">
            <select
              data-testid="terminal-tab-ws-mode"
              aria-label={t('작업 공간 모드', 'Workspace mode')}
              value={p.newMode}
              disabled={p.addingWorkspace}
              onChange={(e) => p.onNewModeChange(e.target.value as WorkspaceMode)}
            >
              <option value="assistant">{t('비서', 'Assistant')}</option>
              <option value="developer">{t('개발자', 'Developer')}</option>
            </select>
            <button className="small-btn" type="submit" data-testid="terminal-tab-ws-submit" disabled={p.addingWorkspace}>
              {t('폴더 고르기', 'Choose folder')}
            </button>
            <button className="ghost small-btn" type="button" data-testid="terminal-add-ws-cancel" onClick={p.onToggleAddForm}>
              {t('취소', 'Cancel')}
            </button>
          </div>
          <ModeNote mode={p.newMode} testId="terminal-add-ws-mode-hint" />
        </form>
      )}

      {p.atSessionCap && <small className="hint" data-testid="terminal-session-cap">{totalLimitReason()}</small>}
    </div>
  );
}
