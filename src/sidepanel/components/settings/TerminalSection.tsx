import { useEffect, useState } from 'react';
import { t } from '../../../lib/i18n';
import { disableNativeMessaging, enableNativeMessaging } from '../../../lib/native/permissions';
import type { WorkspaceMode } from '../../../lib/native/protocol';
import {
  terminalCloseTabsPolicy,
  terminalViewMode,
  type Settings,
  type TerminalCloseTabsPolicy,
  type TerminalSettings,
  type TerminalViewMode,
} from '../../../lib/settings';
import {
  HELPER_INSTALL_CMD,
  agentTierLabel,
  isMacPlatform,
  terminalViewModeHint,
  workspaceModeHint,
  workspaceModeLabel,
  type TerminalController,
} from '../../terminal';
import { CopyBlock } from '../Bridge';
import { TerminalVersionNotice } from '../TerminalVersionNotice';
import { Check } from './fields';
import { Info } from './Info';

interface TerminalSectionProps {
  settings: Settings;
  save: (s: Settings) => void | Promise<void>;
  terminal?: TerminalController;
  /** Optional override for tests; defaults to navigator platform detection. */
  isMac?: boolean;
}

export function TerminalSection({ settings, save, terminal, isMac = isMacPlatform() }: TerminalSectionProps) {
  const cfg = settings.terminal ?? {};
  const enabled = !!cfg.enabled;
  const viewMode = terminalViewMode(settings);
  const closeTabsPolicy = terminalCloseTabsPolicy(settings);
  const [busy, setBusy] = useState(false);
  const [confirmDisable, setConfirmDisable] = useState<string | null>(null);
  const [permError, setPermError] = useState<string | null>(null);
  const [wsName, setWsName] = useState('');
  const [wsMode, setWsMode] = useState<WorkspaceMode>('assistant');
  const [workspaceEdit, setWorkspaceEdit] = useState<
    { id: string; action: 'rename'; name: string } | { id: string; action: 'remove'; deleteData: boolean } | null
  >(null);

  const patch = (next: Partial<TerminalSettings>) => save({ ...settings, terminal: { ...cfg, ...next } });

  useEffect(() => {
    if (terminal?.lastAddedWorkspaceId) setWsName('');
  }, [terminal?.lastAddedWorkspaceId]);

  const onToggle = async (next: boolean) => {
    setBusy(true);
    setPermError(null);
    try {
      if (next) {
        const granted = await enableNativeMessaging(() => terminal?.connect());
        if (!granted) {
          setPermError(
            t(
              '기본 앱과 통신(nativeMessaging) 권한이 허용되지 않아 터미널을 켜지 못했습니다.',
              'The optional nativeMessaging permission was not granted, so Terminal was not enabled.',
            ),
          );
          return;
        }
        await patch({ enabled: true });
      } else {
        await disableNativeMessaging(() => terminal?.disconnect());
        await patch({ enabled: false });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleAddWorkspace = () => {
    if (terminal?.connectionState === 'connected' && !terminal.addingWorkspace) terminal.addWorkspace(wsMode, wsName);
  };

  const detectedAgents = terminal?.hello?.agents ?? [];
  const savedAgentMissing = !!cfg.defaultAgent && !detectedAgents.some((a) => a.id === cfg.defaultAgent);

  return (
    <section id="set-terminal" data-testid="terminal-settings">
      <h3>
        {t('터미널 (베타)', 'Terminal (Beta)')}
        <Info>
          {t(
            '사이드 패널에서 Claude Code, Codex 등 로컬 AI CLI를 실행하고 Palinurus MCP를 자동으로 연결합니다. 확장은 임의 명령을 보내지 않으며, 사용자가 고른 작업 공간과 등록된 에이전트 ID만 로컬 헬퍼로 전달합니다.',
            'Run local AI CLIs such as Claude Code or Codex in the side panel with Palinurus MCP connected automatically. The extension never sends arbitrary commands—only your chosen workspace and preset agent ID to the local helper.',
          )}
        </Info>
      </h3>
      <Check
        testId="terminal-enabled"
        checked={enabled}
        disabled={busy}
        onChange={(on) => {
          if (!on && terminal?.session) {
            setConfirmDisable(terminal.session.session_id);
            return;
          }
          setConfirmDisable(null);
          void onToggle(on);
        }}
        label={t('사이드 패널 터미널 탭 켜기', 'Enable the side panel Terminal tab')}
        desc={t(
          '로컬 도우미 프로그램과 통신해 선택한 AI CLI를 실행합니다. 켤 때 선택 권한(nativeMessaging)을 요청하고, 끄면 즉시 반납합니다.',
          'Communicates with the local helper to run AI CLIs you choose. Requests the optional nativeMessaging permission when turned on and revokes it immediately when turned off.',
        )}
      />
      {enabled && confirmDisable && confirmDisable === terminal?.session?.session_id && (
        <div className="terminal-stop-prompt" role="alertdialog" aria-labelledby="terminal-disable-warning">
          <p id="terminal-disable-warning">
            {t('터미널을 끄면 실행 중인 세션이 끝납니다.', 'Turning off Terminal will end the running session.')}
          </p>
          <div className="row tight">
            <button className="small-btn" onClick={() => {
              setConfirmDisable(null);
              void onToggle(false);
            }}>
              {t('터미널 끄기', 'Turn off Terminal')}
            </button>
            <button className="ghost small-btn" onClick={() => setConfirmDisable(null)}>
              {t('취소', 'Cancel')}
            </button>
          </div>
        </div>
      )}
      <div className="warn-box" data-testid="terminal-risk-note">
        {t(
          '터미널을 켜면 이 확장이 도우미 프로그램을 통해 이 컴퓨터에서 명령줄 AI 도구를 실행할 수 있습니다. 그 도구는 사용자 계정의 권한으로 셸 명령을 실행하고 파일을 읽고 쓸 수 있으므로, 이 확장을 장악한 사람도 같은 일을 할 수 있습니다. 쓰지 않는다면 꺼 두세요.',
          'With the terminal on, this extension can start a command-line AI tool on this computer through the helper. That tool can run shell commands and read or write files with your user account’s rights, so anyone who took over this extension could do the same. Keep it off if you do not use it.',
        )}
      </div>
      {permError && (
        <div className="status bad" data-testid="terminal-permission-error">
          {permError}
        </div>
      )}
      {!isMac && (
        <p className="hint small" data-testid="terminal-platform-note">
          {t(
            '터미널 기능은 현재 macOS만 지원합니다. Windows와 Linux는 곧 지원할 예정입니다.',
            'Terminal currently supports macOS only. Windows and Linux support is coming soon.',
          )}
        </p>
      )}
      {enabled && terminal && (
        <>
          <div className="terminal-settings-block">
            <div className="row tight">
              <span
                className={terminal.connectionState === 'connected' && terminal.hello ? 'status ok grow' : 'status grow'}
                data-testid="terminal-helper-status"
              >
                {terminal.connectionState === 'connected' && terminal.hello
                  ? t(`● 연결됨 · 헬퍼 ${terminal.hello.version}`, `● Connected · Helper ${terminal.hello.version}`)
                  : terminal.connectionState === 'connecting'
                    ? t('헬퍼에 연결하는 중…', 'Connecting to helper…')
                    : terminal.connectionState === 'not_installed'
                      ? t('헬퍼가 설치되어 있지 않습니다', 'Helper is not installed')
                      : t('헬퍼에 연결되지 않음', 'Helper not connected')}
              </span>
              {terminal.connectionState !== 'connected' && (
                <button className="ghost small-btn" data-testid="terminal-reconnect" onClick={() => terminal.connect()}>
                  {t('다시 연결', 'Reconnect')}
                </button>
              )}
              {terminal.hello && (
                <button className="ghost small-btn" data-testid="terminal-refresh-agents"
                  disabled={terminal.refreshingAgents || terminal.starting || terminal.addingWorkspace}
                  onClick={() => terminal.refreshAgents()}>
                  {terminal.refreshingAgents ? t('찾는 중…', 'Scanning…') : t('다시 찾기', 'Scan again')}
                </button>
              )}
            </div>

            <TerminalVersionNotice helperVersion={terminal.hello?.version} mismatch={terminal.versionMismatch} testId="terminal-version-mismatch" />

            {terminal.connectionState === 'connected' && terminal.hello ? (
              <div className="terminal-agent-list" data-testid="terminal-detected-agents">
                <span className="small muted">{t('찾은 에이전트', 'Detected agents')}:</span>
                {detectedAgents.length === 0 ? (
                  <span className="small muted"> {t('없음', 'None')}</span>
                ) : (
                  <div className="row">
                    {detectedAgents.map((agent) => (
                      <span key={agent.id} className="pill plain">
                        {agent.name ?? agent.id}
                        {agent.version ? ` ${agent.version}` : ''}
                        {' · '}
                        {agentTierLabel(agent.tier)}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <div className="terminal-install-box" data-testid="terminal-install-guide">
                <p className="hint small">
                  {t(
                    'macOS 터미널에서 아래 한 줄을 실행해 로컬 헬퍼를 설치한 뒤 "다시 연결"을 누르세요.',
                    'Run this one-line command in your macOS terminal to install the local helper, then press Reconnect.',
                  )}
                </p>
                <CopyBlock wrap testId="terminal-install-cmd" text={HELPER_INSTALL_CMD} />
              </div>
            )}
          </div>

          <div className="terminal-settings-block" data-testid="terminal-workspaces">
            <div className="row tight">
              <span className="small muted grow">{t('작업 공간', 'Workspaces')}</span>
              <button
                className="ghost small-btn"
                data-testid="terminal-ws-refresh"
                disabled={terminal.connectionState !== 'connected'}
                onClick={() => terminal.listWorkspaces()}
              >
                {t('새로고침', 'Refresh')}
              </button>
            </div>
            {terminal.lastError && (
              <div className="status bad" role="alert">{terminal.lastError}</div>
            )}
            {terminal.workspaces.length === 0 ? (
              <p className="hint small">
                {t('등록된 작업 공간이 없습니다. 아래에서 폴더를 추가하세요.', 'No workspaces yet. Add one below.')}
              </p>
            ) : (
              <ul className="terminal-ws-list">
                {terminal.workspaces.map((ws) => (
                  <li key={ws.workspace_id} className="terminal-ws-row" data-testid="terminal-workspace-row">
                    <div className="terminal-ws-details">
                      <span className="ell grow">{ws.name}</span>
                      <span className="tag">{workspaceModeLabel(ws.mode)}</span>
                      {ws.mode === 'developer' && (
                        <label className="small">
                          <input type="checkbox" data-testid={`terminal-personal-${ws.workspace_id}`}
                            checked={cfg.personalWorkspaces?.includes(ws.workspace_id) ?? false}
                            onChange={e => {
                              const ids = new Set(cfg.personalWorkspaces);
                              if (e.target.checked) ids.add(ws.workspace_id);
                              else ids.delete(ws.workspace_id);
                              void patch({ personalWorkspaces: [...ids] });
                            }} />
                          {t('개인 정보', 'Personal info')}
                        </label>
                      )}
                      <button
                        className="ghost small-btn"
                        data-testid={`terminal-open-folder-${ws.workspace_id}`}
                        onClick={() => {
                          terminal.clearError();
                          terminal.openFolder(ws.workspace_id);
                        }}
                      >
                        {t('폴더 열기', 'Open folder')}
                      </button>
                    </div>
                    <div className="row tight">
                      <button className="ghost small-btn" data-testid={`terminal-ws-rename-${ws.workspace_id}`} onClick={() => {
                        terminal.clearError();
                        setWorkspaceEdit({ id: ws.workspace_id, action: 'rename', name: ws.name });
                      }}>
                        {t('이름 변경', 'Rename')}
                      </button>
                      <button className="ghost small-btn" data-testid={`terminal-ws-remove-${ws.workspace_id}`} onClick={() => {
                        terminal.clearError();
                        setWorkspaceEdit({ id: ws.workspace_id, action: 'remove', deleteData: false });
                      }}>
                        {t('삭제', 'Remove')}
                      </button>
                    </div>
                    {workspaceEdit?.id === ws.workspace_id && (
                      <form onSubmit={e => {
                        e.preventDefault();
                        if (workspaceEdit.action === 'rename') {
                          const name = workspaceEdit.name.trim();
                          if (!name) return;
                          terminal.renameWorkspace(ws.workspace_id, name);
                        } else {
                          terminal.removeWorkspace(ws.workspace_id, workspaceEdit.deleteData);
                        }
                        setWorkspaceEdit(null);
                      }}>
                        {workspaceEdit.action === 'rename' ? (
                          <input
                            type="text"
                            aria-label={t('작업 공간 이름', 'Workspace name')}
                            autoFocus
                            value={workspaceEdit.name}
                            onChange={e => setWorkspaceEdit({ ...workspaceEdit, name: e.target.value })}
                          />
                        ) : (
                          <>
                            <p className="hint small">
                              {t(`“${ws.name}”을 작업 공간 목록에서 삭제할까요? 폴더와 그 안의 파일은 그대로 둡니다.`,
                                `Remove “${ws.name}” from the workspace list? The folder and its files will be kept.`)}
                            </p>
                            {terminal.session?.workspace_id === ws.workspace_id && (
                              <p className="hint small">
                                {t('이 작업 공간에서 실행 중인 세션은 계속 실행됩니다.', 'The session running in this workspace keeps running.')}
                              </p>
                            )}
                            {ws.mode === 'developer' ? (
                              <label className="small">
                                <input type="checkbox" data-testid="terminal-ws-delete-data"
                                  checked={workspaceEdit.deleteData}
                                  onChange={e => setWorkspaceEdit({ ...workspaceEdit, deleteData: e.target.checked })} />
                                {t('Palinurus가 보관한 이 작업 공간의 기록도 삭제', 'Also delete the records Palinurus kept for this workspace')}
                              </label>
                            ) : (
                              <p className="hint small">
                                {t('비서 작업 공간의 기록은 폴더 안(memory/, tasks/)에 있으며 그대로 둡니다.',
                                  'An assistant workspace keeps its records inside the folder (memory/, tasks/); they are left as they are.')}
                              </p>
                            )}
                          </>
                        )}
                        <div className="row tight">
                          <button className="ghost small-btn" type="submit" data-testid="terminal-ws-edit-submit"
                            disabled={workspaceEdit.action === 'rename' && !workspaceEdit.name.trim()}>
                            {workspaceEdit.action === 'rename' ? t('저장', 'Save') : t('목록에서 삭제', 'Remove from list')}
                          </button>
                          <button className="ghost small-btn" type="button" onClick={() => setWorkspaceEdit(null)}>
                            {t('취소', 'Cancel')}
                          </button>
                        </div>
                      </form>
                    )}
                  </li>
                ))}
              </ul>
            )}
            <form className="terminal-workspace-form" onSubmit={e => { e.preventDefault(); handleAddWorkspace(); }}>
              <input
                type="text"
                data-testid="terminal-ws-name"
                value={wsName}
                onChange={(e) => setWsName(e.target.value)}
                aria-label={t('새 작업 공간 이름', 'New workspace name')}
                placeholder={t('새 작업 공간 이름 (선택 사항)', 'New workspace name (optional)')}
                disabled={terminal.addingWorkspace}
              />
              <div className="terminal-setup-row">
                <select
                  data-testid="terminal-ws-mode"
                  aria-label={t('작업 공간 모드', 'Workspace mode')}
                  value={wsMode}
                  disabled={terminal.addingWorkspace}
                  onChange={(e) => setWsMode(e.target.value as WorkspaceMode)}
                >
                  <option value="assistant">{t('비서', 'Assistant')}</option>
                  <option value="developer">{t('개발자', 'Developer')}</option>
                </select>
                <button
                  className="ghost"
                  type="submit"
                  data-testid="terminal-ws-add"
                  disabled={terminal.connectionState !== 'connected' || terminal.addingWorkspace}
                >
                  {t('추가', 'Add')}
                </button>
              </div>
              <small className="hint">{workspaceModeHint(wsMode)}</small>
            </form>
          </div>

          <label className="field">
            <span>{t('기본 에이전트', 'Default agent')}</span>
            <select
              data-testid="terminal-default-agent"
              value={cfg.defaultAgent ?? ''}
              onChange={(e) => void patch({ defaultAgent: e.target.value || undefined })}
            >
              <option value="">{t('자동 (첫 번째 사용 가능)', 'Auto (first available)')}</option>
              {savedAgentMissing && <option value={cfg.defaultAgent}>{cfg.defaultAgent}</option>}
              {detectedAgents.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name ?? agent.id} ({agentTierLabel(agent.tier)})
                </option>
              ))}
            </select>
          </label>

          <label className="field">
            <span>{t('에이전트 탭 보기 방식', 'Agent tab view mode')}</span>
            <select
              data-testid="terminal-view-mode"
              value={viewMode}
              onChange={(e) => void patch({ viewMode: e.target.value as TerminalViewMode })}
            >
              <option value="background">{t('백그라운드 모드 (접힌 탭 그룹)', 'Background mode (collapsed tab group)')}</option>
              <option value="view">{t('보기 모드 (작업 탭을 앞에 표시)', 'View mode (bring working tab to front)')}</option>
            </select>
            <small className="hint">{terminalViewModeHint(viewMode)}</small>
          </label>

          <label className="field">
            <span>{t('세션 끝낼 때 에이전트 탭 처리', 'When stopping a session with agent tabs')}</span>
            <select
              data-testid="terminal-close-tabs-policy"
              value={closeTabsPolicy}
              onChange={(e) => void patch({ closeTabsOnStop: e.target.value as TerminalCloseTabsPolicy })}
            >
              <option value="ask">{t('매번 묻기', 'Ask every time')}</option>
              <option value="cleanup">{t('에이전트 탭 정리', 'Clean up agent tabs')}</option>
              <option value="keep">{t('남겨 두기', 'Keep tabs open')}</option>
            </select>
          </label>
        </>
      )}
    </section>
  );
}
