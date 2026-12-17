import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { formatAgentTabStatus, MAX_AGENT_TABS } from '../../lib/browser/agent-tabs';
import { t } from '../../lib/i18n';
import { MAX_TABS_PER_ACCOUNT, type AccountCli } from '../../lib/accounts';
import { AGENT_EFFORT_LEVELS, type AttachMime, type WorkspaceMode } from '../../lib/native/protocol';
import { loadProjects, repickFolderPath } from '../../lib/projects/store';
import { EMPTY_PROJECTS, type ProjectsState } from '../../lib/projects/types';
import {
  bridgePort,
  newBridgeToken,
  terminalCloseTabsPolicy,
  terminalViewMode,
  type Settings,
  type TerminalCloseTabsPolicy,
  type TerminalViewMode,
} from '../../lib/settings';
import type { BridgeState } from '../bridge';
import type { AgentTabsController } from '../hooks';
import {
  HELPER_INSTALL_CMD,
  agentTierLabel,
  filterAgentsForWorkspace,
  isMacPlatform,
  terminalViewModeHint,
  workspaceModeHint,
  statusWorkspaceLabel,
  workspaceModeLabel,
  MAX_HELPER_SESSIONS,
  type TerminalController,
} from '../terminal';
import { describeHelperError } from '../terminal-errors';
import { STOP_KEY } from '../terminal-keys';
import { startExtras } from '../terminal-start';
import { defaultInternet } from '../terminal-protection';
import { AllSessionsMenu } from '../sessions/AllSessionsMenu';
import { candidatesFor } from '../sessions/candidates-input';
import { CliProjectRow } from '../sessions/CliProjectRow';
import { CliRightsSheet } from '../sessions/CliRightsSheet';
import { startedRightsFor, type CliRightsChoice } from '../sessions/cli-start-rights';
import { confirmLabel, ProtectionLine } from '../sessions/ProtectionLine';
import { useSessionStarts, type StartedRights } from '../sessions/session-starts';
import { useEffortChoices } from '../sessions/useEffortChoices';
import { staleFolders } from '../sessions/stale-folders';
import { allSessions, cliTabs, helperIdOf, tabIdOf, type CliTabInput } from '../sessions/cli-tabs';
import { NewSessionMenu } from '../sessions/NewSessionMenu';
import { accountLimitReason, defaultAccountId, totalLimitReason } from '../sessions/newSessionCandidates';
import { isPhotoMime, photoRefusal, toBase64, type SessionPhoto } from '../sessions/photos';
import { SessionMenu } from '../sessions/SessionMenu';
import { SessionPhotoRow } from '../sessions/SessionPhotoRow';
import { openSessionsOf, type SessionAccounts } from '../sessions/session-accounts';
import { SessionTabs } from '../sessions/SessionTabs';
import type { BridgeCard } from '../card-queue';
import { BridgeConfirmBar, CopyBlock, hasBridgeWaitingCard } from './Bridge';
import { TerminalCanvas, type TerminalAdapter } from './TerminalCanvas';
import { TerminalVersionNotice } from './TerminalVersionNotice';

/** A CLI and account picked outside the Terminal tab. `nonce` tells one pick from the next. */
export interface StartRequest {
  cli: AccountCli;
  accountId: string;
  nonce: number;
}

const NO_ACCOUNTS: SessionAccounts = { accountOf: new Map(), expectStart: () => {} };

export interface TerminalTabProps {
  active: boolean;
  settings: Settings;
  saveSettings: (s: Settings) => Promise<void>;
  terminal: TerminalController;
  bridge: BridgeState;
  agentTabs?: AgentTabsController;
  /** True when background mode wants to collapse the Pilot group, but the user's active tab is inside it. */
  collapseDeferred?: boolean;
  openSettings: (section?: string) => void;
  /** With the session screen on: the cards that belong on the shown session's screen; the others wait behind the strip (workspaces §7.1). */
  cardFilter?: (card: BridgeCard) => boolean;
  /** Which account each session runs on, and the account of the next start (shared with the Chat tab's ＋ menu). */
  sessionAccounts?: SessionAccounts;
  /** A CLI picked in the Chat tab's ＋ menu or first-start screen: opens the start form on it. Handled once. */
  startRequest?: StartRequest;
  onStartRequestHandled?: () => void;
  /** The lane of a CLI session (its colour and number), once known. */
  laneOf?: CliTabInput['laneOf'];
  /** Optional override for tests; defaults to navigator platform detection. */
  isMac?: boolean;
  /** Optional xterm factory override for unit tests. */
  terminalFactory?: () => TerminalAdapter;
}

const EMPTY_AGENT_TABS: AgentTabsController = {
  ids: [],
  count: 0,
  max: MAX_AGENT_TABS,
  discardedCount: 0,
  register: () => {},
  touch: () => {},
  unregister: () => {},
  replace: () => {},
  setRunning: () => {},
  onRemoved: () => () => {},
  onReplaced: () => () => {},
  cleanup: async () => ({ closed: [], ungrouped: [] }),
  current: () => ({ ids: [], count: 0, max: MAX_AGENT_TABS, discardedCount: 0 }),
};

export function TerminalTab({
  active,
  settings,
  saveSettings,
  terminal,
  bridge,
  agentTabs = EMPTY_AGENT_TABS,
  collapseDeferred = false,
  openSettings,
  cardFilter,
  sessionAccounts = NO_ACCOUNTS,
  startRequest,
  onStartRequestHandled,
  laneOf,
  isMac = isMacPlatform(),
  terminalFactory,
}: TerminalTabProps) {
  const [selectedWsId, setSelectedWsId] = useState<string>(settings.terminal?.lastWorkspaceId ?? '');
  const [selectedAgentId, setSelectedAgentId] = useState<string>(settings.terminal?.defaultAgent ?? '');
  const [addingWs, setAddingWs] = useState(false);
  const [newWsName, setNewWsName] = useState('');
  const [newWsMode, setNewWsMode] = useState<WorkspaceMode>('assistant');
  const [savingStartSettings, setSavingStartSettings] = useState(false);
  const [cleaningUp, setCleaningUp] = useState(false);
  const [stopPromptSessionId, setStopPromptSessionId] = useState<string | null>(null);
  const [rememberStopChoice, setRememberStopChoice] = useState(false);
  const [newOpen, setNewOpen] = useState(false);
  const [selectedAccountId, setSelectedAccountId] = useState('');
  const efforts = useEffortChoices();
  const [startError, setStartError] = useState<string | undefined>();
  const [menu, setMenu] = useState<'add' | 'all' | 'session' | null>(null);
  const [rightsChoice, setRightsChoice] = useState<CliRightsChoice>({});
  const [rightsOpen, setRightsOpen] = useState(false);
  const [projects, setProjects] = useState<ProjectsState>(EMPTY_PROJECTS);
  /** With a state, shows it; without, reads storage again. Only the session screen reads projects; a read that fails leaves the list as it was. */
  const refreshProjects = useCallback(async (next?: ProjectsState) => {
    try {
      setProjects(next ?? (await loadProjects()));
    } catch (e) {
      console.warn('[palinurus] the projects could not be read:', e instanceof Error ? e.name : typeof e);
    }
  }, []);
  const sessionScreenOn = !!settings.sessionScreen;
  useEffect(() => {
    if (sessionScreenOn) void refreshProjects();
  }, [sessionScreenOn, refreshProjects]);
  /** The last start sent, to note again when the user confirms a refused one. */
  const lastStartRef = useRef<{ accountId: string; agentId: string; resume: boolean; started?: StartedRights } | null>(null);
  /** Folders the user picked again after a refused start named them as gone; and why a pick did not work. */
  const [repicked, setRepicked] = useState<ReadonlySet<string>>(new Set());
  const [repickError, setRepickError] = useState<string | undefined>();
  const [photosBySession, setPhotosBySession] = useState<Record<string, readonly SessionPhoto[]>>({});
  const [photoError, setPhotoError] = useState<string | undefined>();
  const photosRef = useRef(photosBySession);
  photosRef.current = photosBySession;

  const termSizeRef = useRef<{ cols: number; rows: number }>({ cols: 80, rows: 24 });
  const savingStartRef = useRef(false);

  const viewMode = terminalViewMode(settings);
  const closeTabsPolicy = terminalCloseTabsPolicy(settings);
  const drawerOpen = hasBridgeWaitingCard(bridge, cardFilter);
  const workspaces = terminal.workspaces;
  const detectedAgents = terminal.hello?.agents ?? [];
  const starting = savingStartSettings || !!terminal.starting;
  const tabsMode = !!settings.sessionScreen;
  const connected = terminal.connectionState === 'connected' && !!terminal.hello;
  const sessions = terminal.sessions;
  const session = sessions.find((s) => s.session_id === terminal.selectedSessionId) ?? null;
  const atSessionCap = sessions.length >= MAX_HELPER_SESSIONS;
  const { startedOf, expectStarted } = useSessionStarts(sessions, !!terminal.starting, connected);
  // A session on a saved account is named by that account (session-screen §6); the CLI's own login keeps the CLI's name.
  const accountNameOf = useCallback(
    (sessionId: string, agent: string) => {
      const accountId = terminal.endedSessions.find((e) => e.session_id === sessionId)?.account_id ?? sessionAccounts.accountOf.get(sessionId);
      return accountId ? (settings.accounts ?? []).find((a) => a.id === accountId && a.cli === agent)?.name : undefined;
    },
    [terminal.endedSessions, sessionAccounts.accountOf, settings.accounts],
  );
  const tabs = useMemo(
    () => cliTabs({ running: sessions, ended: terminal.endedSessions, agents: detectedAgents, waitingIds: terminal.waitingSessionIds, laneOf, accountNameOf }),
    [sessions, terminal.endedSessions, detectedAgents, terminal.waitingSessionIds, laneOf, accountNameOf],
  );
  const candidates = useMemo(
    () => candidatesFor(settings, { connectionState: terminal.connectionState, hello: terminal.hello, sessions }, sessionAccounts.accountOf),
    [settings, terminal.connectionState, terminal.hello, sessions, sessionAccounts.accountOf],
  );
  const savedAccounts = settings.accounts ?? [];

  // A CLI picked outside this tab opens the start form on it.
  useEffect(() => {
    if (!startRequest) return;
    setSelectedAgentId(startRequest.cli);
    setSelectedAccountId(startRequest.accountId);
    setNewOpen(true);
    setStartError(undefined);
    onStartRequestHandled?.();
  }, [startRequest, onStartRequestHandled]);

  // A session's photos go with it: when it ends, its previews are released.
  const runningKey = sessions.map((s) => s.session_id).join('\n');
  useEffect(() => {
    const live = new Set(runningKey.split('\n'));
    const stale = Object.keys(photosRef.current).filter((id) => !live.has(id));
    if (stale.length === 0) return;
    for (const id of stale) for (const photo of photosRef.current[id] ?? []) URL.revokeObjectURL(photo.url);
    setPhotosBySession((prev) => Object.fromEntries(Object.entries(prev).filter(([id]) => live.has(id))));
  }, [runningKey]);
  useEffect(() => () => {
    for (const list of Object.values(photosRef.current)) for (const photo of list) URL.revokeObjectURL(photo.url);
  }, []);
  // The picks of a refused start are forgotten with the refusal.
  const protectionOpen = !!terminal.protectionPrompt;
  useEffect(() => {
    if (!protectionOpen) {
      setRepicked(new Set());
      setRepickError(undefined);
    }
  }, [protectionOpen]);
  // Another session's menu is not this one's.
  useEffect(() => setMenu((m) => (m === 'session' ? null : m)), [terminal.selectedSessionId]);

  // Select newly added workspace automatically when the helper replies with workspace_id.
  useEffect(() => {
    const added = terminal.lastAddedWorkspaceId;
    if (added) {
      setSelectedWsId(added);
      setNewWsName('');
      setAddingWs(false);
    }
  }, [terminal.lastAddedWorkspaceId]);

  // Resolve effective selected workspace id cleanly when workspaces load or change.
  const effectiveWsId = useMemo(() => {
    if (selectedWsId && workspaces.some((w) => w.workspace_id === selectedWsId)) return selectedWsId;
    if (settings.terminal?.lastWorkspaceId && workspaces.some((w) => w.workspace_id === settings.terminal?.lastWorkspaceId)) {
      return settings.terminal.lastWorkspaceId;
    }
    return workspaces[0]?.workspace_id ?? '';
  }, [selectedWsId, workspaces, settings.terminal?.lastWorkspaceId]);

  const activeWorkspace = useMemo(() => {
    const id = session?.workspace_id ?? effectiveWsId;
    return workspaces.find((w) => w.workspace_id === id);
  }, [session?.workspace_id, effectiveWsId, workspaces]);

  // A new session goes into the workspace picked in the setup form, whatever the shown session uses.
  const setupWorkspace = useMemo(() => workspaces.find((w) => w.workspace_id === effectiveWsId), [workspaces, effectiveWsId]);
  const internet = rightsChoice.internet ?? defaultInternet(setupWorkspace?.mode);
  const compatibleAgents = useMemo(() => {
    if (!setupWorkspace) return [];
    return filterAgentsForWorkspace(detectedAgents, setupWorkspace.mode);
  }, [detectedAgents, setupWorkspace]);

  const effectiveAgentId = useMemo(() => {
    if (selectedAgentId && compatibleAgents.some((a) => a.id === selectedAgentId)) return selectedAgentId;
    if (settings.terminal?.defaultAgent && compatibleAgents.some((a) => a.id === settings.terminal?.defaultAgent)) {
      return settings.terminal.defaultAgent;
    }
    return compatibleAgents[0]?.id ?? '';
  }, [selectedAgentId, compatibleAgents, settings.terminal?.defaultAgent]);

  const agentAccounts = savedAccounts.filter((a) => a.cli === effectiveAgentId);
  const effectiveAccountId = selectedAccountId === defaultAccountId(effectiveAgentId as AccountCli) || agentAccounts.some((a) => a.id === selectedAccountId)
    ? selectedAccountId
    : defaultAccountId(effectiveAgentId as AccountCli);
  const effortLevels = AGENT_EFFORT_LEVELS[effectiveAgentId] ?? [];
  const effort = efforts.get(effectiveAgentId, effectiveAccountId);

  const agentNameOf = (id: string): string => detectedAgents.find((a) => a.id === id)?.name ?? id;
  const rightsProject = rightsChoice.applied && projects.projects.find((p) => p.id === rightsChoice.applied?.projectId);
  const rightsFolderCount = rightsProject && rightsChoice.applied
    ? rightsProject.folders.filter((f) => f.path && (rightsChoice.applied?.session.rights[f.id] ?? 'off') !== 'off').length
    : 0;

  if (!isMac) {
    return (
      <div className="terminal-tab terminal-unsupported" data-testid="terminal-unsupported">
        <b>{t('터미널 (베타) · 곧 지원', 'Terminal (Beta) · Coming soon')}</b>
        <p className="hint">
          {t(
            '사이드 패널 터미널은 현재 macOS만 지원합니다. Windows와 Linux는 곧 지원할 예정입니다.',
            'The side panel terminal currently supports macOS only. Windows and Linux support is coming soon.',
          )}
        </p>
        <p className="hint small">
          {t(
            '그동안 바깥 터미널에서 설정 → MCP 연결을 통해 브라우저 도구를 사용할 수 있습니다.',
            'In the meantime, you can use browser tools from an external terminal via Settings → MCP connection.',
          )}
        </p>
      </div>
    );
  }

  const handleWorkspaceChange = (wsId: string) => {
    setSelectedWsId(wsId);
    if (wsId && settings.terminal?.lastWorkspaceId !== wsId) {
      void saveSettings({ ...settings, terminal: { ...settings.terminal, lastWorkspaceId: wsId } });
    }
  };

  const handleViewModeChange = (mode: TerminalViewMode) => {
    void saveSettings({ ...settings, terminal: { ...settings.terminal, viewMode: mode } });
  };

  const handleAddWorkspace = () => {
    if (!terminal.addingWorkspace) terminal.addWorkspace(newWsMode, newWsName);
  };

  const requiresConfirmation = (id: string) =>
    settings.confirmRisky === false && workspaces.find(w => w.workspace_id === id)?.mode !== 'developer';
  const resumeWsId = terminal.exited?.workspace_id || effectiveWsId;

  // A refused start (the helper's, or the panel's own check before it) that lists a folder moved or deleted since it was picked (the stored path is stale):
  // the user picks it again in the helper's dialog, and only the helper's canonical answer is stored.
  const promptPrompt = tabsMode ? terminal.protectionPrompt : undefined;
  const promptApplied = lastStartRef.current?.started?.applied;
  const promptProject = promptApplied && projects.projects.find((p) => p.id === promptApplied.projectId);
  const staleNow = promptPrompt && promptProject ? staleFolders(promptProject.folders, promptPrompt.status.reasons, promptPrompt.stalePaths, repicked) : [];
  const staleLeft = staleNow.filter((f) => !repicked.has(f.id));
  const repickFolder = async (folderId: string) => {
    if (!promptProject) return;
    setRepickError(undefined);
    try {
      const picked = await terminal.pickFolder('project');
      if (!picked) return;
      await refreshProjects(await repickFolderPath(promptProject.id, folderId, picked.path));
      setRepicked((now) => new Set([...now, folderId]));
    } catch (e) {
      setRepickError(e instanceof Error ? e.message : String(e));
    }
  };
  /** The folders are picked again: the refused start is dropped and started anew from the stored projects. */
  const startAgain = () => {
    const resume = lastStartRef.current?.resume ?? false;
    terminal.dismissProtection();
    void handleStart(resume);
  };

  const handleStart = async (resume = false) => {
    const wsId = resume ? resumeWsId : effectiveWsId;
    const agentId = resume ? (terminal.exited?.agent || effectiveAgentId) : effectiveAgentId;
    if (savingStartRef.current || starting || !wsId || !agentId || requiresConfirmation(wsId)) return;

    // A resumed session goes back to the account it ran on; a new one to the account picked in the form.
    // The ended session's own record has its account even after the panel was closed; the panel's notes cover the rest.
    const accountId = resume
      ? (terminal.exited?.account_id ?? sessionAccounts.accountOf.get(terminal.exited?.session_id ?? '') ?? defaultAccountId(agentId as AccountCli))
      : effectiveAccountId;
    const account = savedAccounts.find((a) => a.id === accountId && a.cli === agentId);
    terminal.clearError();
    setStartError(undefined);
    if (accountId.indexOf('default:') !== 0 && !account) {
      setStartError(t('이 계정을 찾을 수 없습니다. 설정에서 계정을 확인하세요.', 'This account no longer exists. Check your accounts in Settings.'));
      return;
    }
    const openOnAccount = openSessionsOf(sessions, sessionAccounts.accountOf).filter((s) => s.kind === 'cli' && s.accountId === accountId).length;
    if (openOnAccount >= MAX_TABS_PER_ACCOUNT) {
      setStartError(accountLimitReason());
      return;
    }
    let extras;
    try {
      // A resume takes the depth chosen for its account (the session menu changes it for the next start or resume).
      extras = startExtras({ agent: agentId, account, accounts: savedAccounts, effort: efforts.get(agentId, accountId) });
    } catch (e) {
      setStartError(e instanceof Error ? e.message : String(e));
      return;
    }
    setStopPromptSessionId(null);
    savingStartRef.current = true;
    setSavingStartSettings(true);
    try {
      // With the session screen on, every start asks for folder protection: the rights the user chose, or no folders at all.
      const started = tabsMode ? { ...startedRightsFor(await loadProjects(), rightsChoice.applied, internet), ...(extras.effort ? { effort: extras.effort } : {}) } : undefined;
      const port = bridgePort(settings);
      const token = settings.bridge?.token || newBridgeToken();
      const needsBridgeSave = !settings.bridge?.enabled || !settings.bridge?.token || settings.bridge?.port !== port;
      const needsWsSave = settings.terminal?.lastWorkspaceId !== wsId;
      if (needsBridgeSave || needsWsSave) {
        await saveSettings({
          ...settings,
          bridge: { ...settings.bridge, enabled: true, port, token },
          terminal: { ...settings.terminal, lastWorkspaceId: wsId },
        });
      }
      const { cols, rows } = termSizeRef.current;
      sessionAccounts.expectStart(accountId, agentId);
      lastStartRef.current = { accountId, agentId, resume, started };
      if (started) expectStarted(agentId, started);
      terminal.startSession({
        workspace_id: wsId,
        agent: agentId,
        cols,
        rows,
        mcp: { port, token },
        ...extras,
        ...(started ? { rights: started.rights } : {}),
        ...(resume ? { resume: true, task_id: terminal.exited?.task_id } : {}),
      });
      setNewOpen(false);
    } catch (e) {
      setStartError(e instanceof Error ? e.message : String(e));
    } finally {
      savingStartRef.current = false;
      setSavingStartSettings(false);
    }
  };

  /** The user answered a refused start: it goes out again with that one confirmation, which is not kept anywhere. */
  const confirmProtection = () => {
    const last = lastStartRef.current;
    if (last) {
      sessionAccounts.expectStart(last.accountId, last.agentId);
      if (last.started) expectStarted(last.agentId, last.started);
    }
    terminal.confirmProtection();
  };
  const declineProtection = () => {
    terminal.dismissProtection();
    setNewOpen(true);
  };

  const handleCleanupTabs = async () => {
    if (cleaningUp || agentTabs.count === 0) return;
    setCleaningUp(true);
    try {
      await agentTabs.cleanup();
    } finally {
      setCleaningUp(false);
    }
  };

  const finishStop = async (sessionId: string, choice: Exclude<TerminalCloseTabsPolicy, 'ask'>, remember: boolean) => {
    setStopPromptSessionId(null);
    if (remember) {
      await saveSettings({
        ...settings,
        terminal: { ...settings.terminal, closeTabsOnStop: choice },
      });
    }
    if (choice === 'cleanup' && agentTabs.count > 0) {
      await handleCleanupTabs();
    }
    terminal.stopSession(sessionId);
  };

  const handleStopClick = () => {
    setRememberStopChoice(false);
    setStopPromptSessionId(session?.session_id ?? null);
  };

  /** ■: one Esc to the shown session's CLI, which stops its current task but not the CLI. */
  const handleInterrupt = () => {
    if (session) terminal.sendInput(STOP_KEY, session.session_id);
  };

  const handleAddPhotos = async (files: File[]) => {
    const sid = session?.session_id;
    if (!sid) return;
    setPhotoError(undefined);
    let count = (photosRef.current[sid] ?? []).length;
    for (const file of files) {
      const refusal = photoRefusal(file, count);
      if (refusal || !isPhotoMime(file.type)) {
        setPhotoError(refusal);
        return;
      }
      try {
        const path = await terminal.attachImage(sid, file.type as AttachMime, toBase64(new Uint8Array(await file.arrayBuffer())));
        const photo: SessionPhoto = { id: path, name: file.name, path, url: URL.createObjectURL(file) };
        setPhotosBySession((prev) => ({ ...prev, [sid]: [...(prev[sid] ?? []), photo] }));
        count += 1;
        // The CLI reads the saved file by its path, typed into its input (the user adds the words and sends).
        terminal.sendInput(`${path} `, sid);
      } catch (e) {
        setPhotoError(e instanceof Error ? e.message : String(e));
        return;
      }
    }
  };

  const handleRemovePhoto = (sid: string, id: string) => {
    const photo = (photosRef.current[sid] ?? []).find((p) => p.id === id);
    if (!photo) return;
    URL.revokeObjectURL(photo.url);
    setPhotosBySession((prev) => ({ ...prev, [sid]: (prev[sid] ?? []).filter((p) => p.id !== id) }));
    void terminal.removeImage(sid, photo.path).catch((e: unknown) => setPhotoError(e instanceof Error ? e.message : String(e)));
  };

  const sessionAccountId = session ? (sessionAccounts.accountOf.get(session.session_id) ?? defaultAccountId(session.agent as AccountCli)) : '';
  const sessionLevels = session ? (AGENT_EFFORT_LEVELS[session.agent] ?? []) : [];
  const sessionThinking = session && sessionLevels.length > 0
    ? {
      levels: sessionLevels,
      startedWith: startedOf.get(session.session_id)?.effort,
      next: efforts.get(session.agent, sessionAccountId),
      onChange: (level: string) => efforts.set(session.agent, sessionAccountId, level),
    }
    : undefined;
  const shownPhotos = session ? (photosBySession[session.session_id] ?? []) : [];
  const askAboutTabs = agentTabs.count > 0 && closeTabsPolicy === 'ask';
  const activeAgentObj = detectedAgents.find((a) => a.id === (session?.agent ?? effectiveAgentId));
  const activeAgentLabel = activeAgentObj?.name ?? session?.agent ?? effectiveAgentId ?? '—';
  const statusModeLabel = activeWorkspace ? workspaceModeLabel(activeWorkspace.mode) : t('작업 공간 없음', 'No workspace');
  const statusWsLabel = statusWorkspaceLabel(activeWorkspace, session);
  const statusTaskLabel = terminal.task ? terminal.task.title : '—';
  const agentTabStatusText = formatAgentTabStatus(agentTabs.count, agentTabs.max, agentTabs.discardedCount);
  const showCollapseNotice = viewMode === 'background' && collapseDeferred && (!!session || !!terminal.exited);

  return (
    <div className="terminal-tab" data-testid="terminal-tab">
      {tabsMode && (connected || tabs.length > 0) && (
        <div className="ss-anchor" data-testid="terminal-session-strip">
          <SessionTabs
            tabs={tabs}
            activeId={terminal.selectedSessionId === null ? undefined : tabIdOf(terminal.selectedSessionId)}
            onSelect={(id) => {
              setMenu(null);
              setNewOpen(false);
              terminal.selectSession(helperIdOf(id));
            }}
            onAdd={() => setMenu((m) => (m === 'add' ? null : 'add'))}
            onShowAll={() => setMenu((m) => (m === 'all' ? null : 'all'))}
            addOpen={menu === 'add'}
            allOpen={menu === 'all'}
          />
          {menu === 'add' && (
            <div className="ss-pop">
              <NewSessionMenu
                candidates={candidates}
                hideModels
                onPickModel={() => {}}
                onPickCli={(cli, accountId) => {
                  setSelectedAgentId(cli);
                  setSelectedAccountId(accountId);
                  setStartError(undefined);
                  setNewOpen(true);
                  setMenu(null);
                }}
                onClose={() => setMenu(null)}
              />
            </div>
          )}
          {menu === 'all' && (
            <div className="ss-pop">
              <AllSessionsMenu
                tabs={allSessions(tabs)}
                activeId={terminal.selectedSessionId === null ? undefined : tabIdOf(terminal.selectedSessionId)}
                onSelect={(id) => {
                  setNewOpen(false);
                  terminal.selectSession(helperIdOf(id));
                }}
                onOpenStartSetting={() => openSettings('start-with')}
                onClose={() => setMenu(null)}
              />
            </div>
          )}
        </div>
      )}

      {tabsMode && (
        <div className="ss-line" data-testid="session-line">
          <span
            className={`terminal-activity-dot ${session ? (session.activity ?? 'busy') : 'off'}`}
            data-testid="terminal-activity"
            data-state={session ? (session.activity ?? 'busy') : 'off'}
            title={!session ? t('대기 중', 'Ready') : session.activity === 'idle' ? t('조용함 (출력 없음 30초)', 'Idle (no output for 30s)') : t('작업 중', 'Busy')}
          />
          <span className="ss-mode">{statusModeLabel}</span>
          <span className="terminal-status-text ell grow">{`${statusWsLabel} · ${activeAgentLabel} · Task: ${statusTaskLabel}`}</span>
          {session && (
            <>
              <button
                type="button"
                className="ghost small-btn"
                data-testid="session-interrupt"
                disabled={session.activity === 'idle'}
                aria-label={t('작업 중단', 'Stop the current task')}
                title={t('작업 중단 (Esc 한 번)', 'Stop the current task (one Esc)')}
                onClick={handleInterrupt}
              >
                ■
              </button>
              <span className="ss-anchor">
                <button
                  type="button"
                  className="ghost small-btn"
                  data-testid="session-menu-button"
                  data-session-menu-button
                  aria-haspopup="dialog"
                  aria-expanded={menu === 'session'}
                  onClick={() => setMenu((m) => (m === 'session' ? null : 'session'))}
                >
                  {t('세션 ···', 'Session ···')}
                </button>
                {menu === 'session' && (
                  <div className="ss-pop">
                    <SessionMenu
                      agentName={activeAgentLabel}
                      limitsUnsupported={session.agent === 'opencode'}
                      thinking={sessionThinking}
                      history={bridge.records.filter((r) => r.sessionId === session.session_id)}
                      protection={session.protection}
                      rights={startedOf.get(session.session_id)?.rights}
                      limits={terminal.limits[session.session_id]}
                      photos={shownPhotos}
                      photoError={photoError}
                      busy={session.activity !== 'idle'}
                      onOpenFolder={() => terminal.openFolder(session.workspace_id)}
                      onEnd={handleStopClick}
                      onKey={(data) => terminal.sendInput(data, session.session_id)}
                      onAttach={(files) => void handleAddPhotos(files)}
                      onRemovePhoto={(id) => handleRemovePhoto(session.session_id, id)}
                      onClose={() => setMenu(null)}
                    />
                  </div>
                )}
              </span>
            </>
          )}
        </div>
      )}

      {tabsMode && session && (startedOf.has(session.session_id) || (session.protection && session.protection.status !== 'none')) && (
        <CliProjectRow
          known={startedOf.has(session.session_id)}
          projectName={startedOf.get(session.session_id)?.projectName}
          folderCount={startedOf.get(session.session_id)?.rights.folders.filter((f) => f.access !== 'off').length ?? 0}
          internet={startedOf.get(session.session_id)?.rights.internet ?? false}
          protection={session.protection}
          agentName={agentNameOf(session.agent)}
        />
      )}

      {!tabsMode && (
        <div className="terminal-status-bar" data-testid="terminal-status-bar">
          <span
            className={`terminal-activity-dot ${session ? (terminal.activity ?? 'busy') : 'off'}`}
            data-testid="terminal-activity"
            data-state={session ? (terminal.activity ?? 'busy') : 'off'}
            title={
              !session
                ? t('대기 중', 'Ready')
                : terminal.activity === 'idle'
                  ? t('조용함 (출력 없음 30초)', 'Idle (no output for 30s)')
                  : t('작업 중', 'Busy')
            }
          />
          <span className="terminal-status-text ell grow">
            {`${statusModeLabel} · ${statusWsLabel} · ${activeAgentLabel} · Task: ${statusTaskLabel}`}
          </span>
          {activeWorkspace && (
            <button
              className="ghost small-btn"
              data-testid="terminal-open-folder"
              onClick={() => terminal.openFolder(activeWorkspace.workspace_id)}
              title={t('Finder에서 작업 폴더 열기', 'Open workspace folder in Finder')}
            >
              {t('폴더 열기', 'Open folder')}
            </button>
          )}
          {session && (
            <button
              className="danger small-btn"
              data-testid="terminal-stop"
              onClick={handleStopClick}
            >
              {t('끝내기', 'Stop')}
            </button>
          )}
        </div>
      )}
      {(session || agentTabs.count > 0) && (
        <div className="terminal-tabs-bar" data-testid="terminal-tabs-bar">
          <span className="small muted grow ell" data-testid="terminal-agent-tabs-status">
            {agentTabStatusText}
          </span>
          <button
            className="ghost small-btn"
            data-testid="terminal-cleanup-tabs"
            disabled={cleaningUp || agentTabs.count === 0}
            onClick={() => void handleCleanupTabs()}
          >
            {t('에이전트 탭 정리', 'Clean up agent tabs')}
          </button>
        </div>
      )}

      {showCollapseNotice && (
        <div className="terminal-collapse-notice" data-testid="terminal-collapse-notice" role="status">
          <span className="small">
            {t('다른 탭으로 이동하면 자동으로 접힙니다', 'Will collapse automatically when you switch to another tab')}
          </span>
        </div>
      )}

      {session && stopPromptSessionId === session.session_id && (
        <div className="terminal-stop-prompt" data-testid={askAboutTabs ? 'terminal-stop-cleanup-prompt' : 'terminal-stop-prompt'}
          role="alertdialog" aria-labelledby="terminal-stop-heading">
          <b className="small" id="terminal-stop-heading">{t('이 세션을 끝낼까요?', 'End this session?')}</b>
          {session.activity !== 'idle' && (
            <span className="small" data-testid="terminal-stop-running">{t('실행 중인 작업도 중지됩니다.', 'The running task stops too.')}</span>
          )}
          {askAboutTabs ? <>
            <span className="small">
              {t(
                `이 세션에서 에이전트가 연 탭 ${agentTabs.count}개를 어떻게 할까요?`,
                `What should we do with the ${agentTabs.count} agent-opened tabs from this session?`,
              )}
            </span>
            <label className="terminal-stop-remember small">
              <input
                type="checkbox"
                data-testid="terminal-stop-remember"
                checked={rememberStopChoice}
                onChange={(e) => setRememberStopChoice(e.target.checked)}
              />
              <span>{t('이 선택 기억하기', 'Remember this choice')}</span>
            </label>
          </> : agentTabs.count > 0 && (
            <span className="small">
              {closeTabsPolicy === 'cleanup'
                ? t('에이전트가 연 탭도 정리합니다.', 'The agent’s tabs will also be cleaned up.')
                : t('에이전트가 연 탭은 열어 둡니다.', 'The agent’s tabs will stay open.')}
            </span>
          )}
          <div className="row tight">
            {askAboutTabs ? <>
              <button
                className="danger small-btn"
                data-testid="terminal-stop-cleanup"
                disabled={cleaningUp}
                onClick={() => void finishStop(session.session_id, 'cleanup', rememberStopChoice)}
              >
                {t('끝내고 탭 정리', 'End and clean up tabs')}
              </button>
              <button
                className="ghost small-btn"
                data-testid="terminal-stop-keep"
                onClick={() => void finishStop(session.session_id, 'keep', rememberStopChoice)}
              >
                {t('끝내고 탭 유지', 'End and keep tabs')}
              </button>
            </> : (
              <button className="danger small-btn" data-testid="terminal-stop-confirm"
                onClick={() => void finishStop(session.session_id, closeTabsPolicy === 'cleanup' ? 'cleanup' : 'keep', false)}>
                {t('끝내기', 'End session')}
              </button>
            )}
            <button
              className="ghost small-btn"
              data-testid="terminal-stop-cancel"
              onClick={() => setStopPromptSessionId(null)}
            >
              {t('취소', 'Cancel')}
            </button>
          </div>
        </div>
      )}

      {!connected && (
        <div className="terminal-setup terminal-disconnected" data-testid="terminal-disconnected">
          <p className="hint small">
            {terminal.connectionState === 'connecting'
              ? t('로컬 헬퍼에 연결하는 중입니다…', 'Connecting to the local helper…')
              : terminal.connectionState === 'not_installed'
                ? t('로컬 헬퍼가 설치되어 있지 않습니다. macOS 터미널에서 아래 한 줄을 실행하세요.', 'The local helper is not installed. Run this one-line command in your macOS terminal.')
                : t('로컬 헬퍼에 연결되지 않았습니다.', 'Not connected to the local helper.')}
          </p>
          {terminal.connectionError && <p className="hint small">{describeHelperError(terminal.connectionError)}</p>}
          {terminal.connectionState !== 'connecting' && <CopyBlock wrap testId="terminal-tab-install-cmd" text={HELPER_INSTALL_CMD} />}
          <div className="row tight">
            <button className="ghost small-btn" data-testid="terminal-tab-reconnect" onClick={() => terminal.connect()}>
              {t('다시 연결', 'Reconnect')}
            </button>
            <button className="ghost small-btn" onClick={() => openSettings('terminal')}>
              {t('터미널 설정', 'Terminal settings')}
            </button>
          </div>
        </div>
      )}

      <TerminalVersionNotice helperVersion={terminal.hello?.version} mismatch={terminal.versionMismatch} testId="terminal-tab-version-mismatch" />

      {!session && terminal.exited && (
        <div className="terminal-exited-bar" data-testid="terminal-exited">
          <span className="small grow">
            {terminal.exited.reason === 'user_stopped'
              ? t('세션을 끝냈습니다.', 'You ended the session.')
              : terminal.exited.reason === 'helper_disconnected'
              ? t('헬퍼가 멈춰 세션이 끝났습니다.', 'The helper stopped, ending the session.')
              : terminal.exited.code === undefined
                ? t('세션이 끝났습니다', 'Session ended')
                : t(`세션이 끝났습니다 (코드 ${terminal.exited.code})`, `Session exited (code ${terminal.exited.code})`)}
          </span>
          <button
            className="small-btn"
            data-testid="terminal-resume"
            disabled={!connected || !workspaces.some(w => w.workspace_id === resumeWsId) || starting || requiresConfirmation(resumeWsId)}
            onClick={() => void handleStart(true)}
          >
            {starting ? t('시작 중…', 'Starting…') : t('이어서 하기', 'Resume')}
          </button>
          {tabsMode && (
            <button className="ghost small-btn" data-testid="terminal-dismiss-ended" onClick={() => terminal.dismissEnded(terminal.exited!.session_id)}>
              {t('닫기', 'Close')}
            </button>
          )}
        </div>
      )}

      {connected && (!session || newOpen) && (
        <div className="terminal-setup" data-testid="terminal-setup">
          {(requiresConfirmation(effectiveWsId) || (terminal.exited && requiresConfirmation(resumeWsId))) && (
            <div className="warn-box" role="alert" data-testid="terminal-confirm-required">
              {t('비서 모드를 시작하거나 이어서 하려면 설정에서 위험한 동작 확인을 켜세요.', 'Enable risky action confirmations in Settings before starting or resuming assistant mode.')}
              <button className="ghost small-btn" onClick={() => openSettings('confirm')}>{t('확인 설정', 'Confirmation settings')}</button>
            </div>
          )}
          <div className="terminal-setup-row">
            <select
              className="grow"
              data-testid="terminal-workspace-select"
              aria-label={t('작업 공간', 'Workspace')}
              value={effectiveWsId}
              onChange={(e) => handleWorkspaceChange(e.target.value)}
            >
              {workspaces.length === 0 ? (
                <option value="">{t('작업 공간을 추가하세요', 'Add a workspace')}</option>
              ) : (
                workspaces.map((ws) => (
                  <option key={ws.workspace_id} value={ws.workspace_id}>
                    {ws.name} ({workspaceModeLabel(ws.mode)})
                  </option>
                ))
              )}
            </select>
            <button
              className="ghost small-btn"
              data-testid="terminal-add-ws-toggle"
              onClick={() => setAddingWs((v) => !v)}
            >
              {addingWs ? t('취소', 'Cancel') : t('+ 추가', '+ Add')}
            </button>
          </div>

          {addingWs && (
            <form className="terminal-workspace-form" data-testid="terminal-add-ws-form"
              onSubmit={e => { e.preventDefault(); handleAddWorkspace(); }}>
              <input
                className="grow"
                type="text"
                data-testid="terminal-tab-ws-name"
                value={newWsName}
                onChange={(e) => setNewWsName(e.target.value)}
                aria-label={t('작업 공간 이름', 'Workspace name')}
                placeholder={t('작업 공간 이름 (선택 사항)', 'Workspace name (optional)')}
                disabled={terminal.addingWorkspace}
              />
              <div className="terminal-setup-row">
                <select
                  data-testid="terminal-tab-ws-mode"
                  aria-label={t('작업 공간 모드', 'Workspace mode')}
                  value={newWsMode}
                  disabled={terminal.addingWorkspace}
                  onChange={(e) => setNewWsMode(e.target.value as WorkspaceMode)}
                >
                  <option value="assistant">{t('비서', 'Assistant')}</option>
                  <option value="developer">{t('개발자', 'Developer')}</option>
                </select>
                <button
                  className="small-btn"
                  type="submit"
                  data-testid="terminal-tab-ws-submit"
                  disabled={terminal.addingWorkspace}
                >
                  {t('폴더 고르기', 'Choose folder')}
                </button>
              </div>
              <small className="hint">{workspaceModeHint(newWsMode)}</small>
            </form>
          )}

          {activeWorkspace && <small className="hint" data-testid="terminal-workspace-mode-hint">{workspaceModeHint(activeWorkspace.mode)}</small>}
          <div className="terminal-setup-row">
            <select
              className="grow"
              data-testid="terminal-agent-select"
              aria-label={t('에이전트', 'Agent')}
              value={effectiveAgentId}
              disabled={compatibleAgents.length === 0}
              onChange={(e) => setSelectedAgentId(e.target.value)}
            >
              {compatibleAgents.length === 0 ? (
                <option value="">
                  {activeWorkspace
                    ? t('이 모드에서 쓸 수 있는 에이전트가 없습니다', 'No compatible agent found for this mode')
                    : t('먼저 작업 공간을 고르세요', 'Select a workspace first')}
                </option>
              ) : (
                compatibleAgents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.name ?? agent.id} ({agentTierLabel(agent.tier)})
                  </option>
                ))
              )}
            </select>
            {agentAccounts.length > 0 && (
              <select
                data-testid="terminal-account-select"
                aria-label={t('계정', 'Account')}
                value={effectiveAccountId}
                onChange={(e) => setSelectedAccountId(e.target.value)}
              >
                <option value={defaultAccountId(effectiveAgentId as AccountCli)}>{t('기본 계정', 'Default account')}</option>
                {agentAccounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            )}
            {effortLevels.length > 0 && (
              <select
                data-testid="terminal-effort-select"
                aria-label={t('생각 깊이', 'Thinking depth')}
                title={t('시작할 때 정합니다. 다음 시작부터 적용됩니다.', 'Set at start.')}
                value={effortLevels.some((l) => l === effort) ? effort : ''}
                onChange={(e) => efforts.set(effectiveAgentId, effectiveAccountId, e.target.value)}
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
              value={viewMode}
              onChange={(e) => handleViewModeChange(e.target.value as TerminalViewMode)}
            >
              <option value="background">{t('백그라운드', 'Background')}</option>
              <option value="view">{t('보기', 'View')}</option>
            </select>
            <button
              className="small-btn"
              data-testid="terminal-start"
              disabled={starting || atSessionCap || !effectiveWsId || !effectiveAgentId || requiresConfirmation(effectiveWsId)}
              onClick={() => void handleStart(false)}
            >
              {starting ? t('시작 중…', 'Starting…') : t('시작', 'Start')}
            </button>
            {newOpen && sessions.length > 0 && (
              <button className="ghost small-btn" data-testid="terminal-new-cancel" onClick={() => setNewOpen(false)}>
                {t('취소', 'Cancel')}
              </button>
            )}
          </div>
          {tabsMode && (
            <CliProjectRow
              known
              projectName={rightsProject?.name}
              folderCount={rightsFolderCount}
              internet={internet}
              agentName={agentNameOf(effectiveAgentId)}
              onOpen={() => { void refreshProjects(); setRightsOpen(true); }}
            />
          )}
          {atSessionCap && <small className="hint" data-testid="terminal-session-cap">{totalLimitReason()}</small>}
          <small className="hint" data-testid="terminal-view-mode-hint">{terminalViewModeHint(viewMode)}</small>
        </div>
      )}

      {(terminal.lastError || startError) && (
        <div className="terminal-error-bar" data-testid="terminal-error" role="alert">
          <span className="small grow">{terminal.lastError ?? startError}</span>
          <button className="ghost small-btn" onClick={() => { terminal.clearError(); setStartError(undefined); }}>
            ✕
          </button>
        </div>
      )}

      {tabsMode && terminal.protectionPrompt && (
        <div className="ss-protect-ask" data-testid="protection-prompt" data-kind={terminal.protectionPrompt.kind} role="alertdialog" aria-label={t('폴더 보호', 'Folder protection')}>
          <ProtectionLine status={terminal.protectionPrompt.status} cliName={agentNameOf(lastStartRef.current?.agentId ?? effectiveAgentId)} testId="protection-prompt-status" />
          <p className="hint small">
            {terminal.protectionPrompt.kind === 'unprotected'
              ? t('보호를 적용하지 못해 CLI를 시작하지 않았습니다. 보호 없이 시작하는 선택은 이번 한 번만 적용되고 기억하지 않습니다.', 'Protection could not be applied, so the CLI was not started. Starting without it counts for this start only and is never remembered.')
              : t('일부만 보호됩니다. 시작하는 선택은 이번 한 번만 적용되고 기억하지 않습니다.', 'Protection is partial. Starting counts for this start only and is never remembered.')}
          </p>
          {staleNow.length > 0 && (
            <div className="ss-stale" data-testid="protection-repick">
              <p className="hint small">{t('아래 폴더가 저장된 위치에 없습니다. 폴더를 다시 골라야 시작할 수 있습니다.', 'These folders are no longer where they were saved. Pick them again to start.')}</p>
              {staleNow.map((f) => (
                <div className="row tight" key={f.id}>
                  <span className="grow ell">{f.name}</span>
                  {repicked.has(f.id)
                    ? <span className="small" data-testid={`protection-repicked-${f.id}`}>{t('다시 골랐습니다', 'Picked again')}</span>
                    : <button type="button" className="ghost small-btn" data-testid={`protection-repick-${f.id}`} onClick={() => void repickFolder(f.id)}>{t('다시 고르기', 'Pick again')}</button>}
                </div>
              ))}
              {repickError && <p className="hint small" role="alert" data-testid="protection-repick-error">{repickError}</p>}
              {staleLeft.length === 0 && (
                <button type="button" className="small-btn" data-testid="protection-start-again" disabled={starting} onClick={startAgain}>
                  {t('다시 고른 폴더로 시작', 'Start with the folders picked again')}
                </button>
              )}
            </div>
          )}
          <div className="row tight">
            <button type="button" className="danger small-btn" data-testid="protection-confirm" disabled={starting} onClick={confirmProtection}>
              {confirmLabel(terminal.protectionPrompt.kind)}
            </button>
            <button type="button" className="ghost small-btn" data-testid="protection-cancel" onClick={declineProtection}>
              {t('시작하지 않기', 'Do not start')}
            </button>
          </div>
        </div>
      )}

      {tabsMode && rightsOpen && (
        <CliRightsSheet
          projects={projects}
          applied={rightsChoice.applied}
          internet={internet}
          agent={effectiveAgentId}
          agentName={agentNameOf(effectiveAgentId)}
          protection={terminal.protectionPrompt?.status}
          pickFolder={() => terminal.pickFolder('project')}
          onApplied={(applied, nextInternet) => setRightsChoice({ applied, internet: nextInternet })}
          onProjectsChanged={refreshProjects}
          onClose={() => setRightsOpen(false)}
        />
      )}

      {active && drawerOpen && (
        <div className="terminal-drawer" data-testid="terminal-drawer">
          <BridgeConfirmBar bridge={bridge} only={cardFilter} />
        </div>
      )}

      {session && <SessionPhotoRow photos={shownPhotos} onRemove={(id) => handleRemovePhoto(session.session_id, id)} />}

      <div className={`terminal-viewport${!session && !terminal.exited ? ' terminal-viewport-idle' : ''}`}>
        {!session && !terminal.exited && connected && (
          <div className="terminal-onboarding" data-testid="terminal-onboarding">
            <ol>
              <li>{t('작업 공간을 추가하거나 선택하세요.', 'Add or select a workspace.')}</li>
              <li>{t('에이전트를 선택하세요.', 'Select an agent.')}</li>
              <li>{t('시작을 누르세요.', 'Press Start.')}</li>
            </ol>
          </div>
        )}
        <TerminalCanvas
          active={active}
          sessionId={session?.session_id ?? null}
          drawerOpen={drawerOpen}
          subscribeOutput={terminal.subscribeOutput}
          onInput={terminal.sendInput}
          onResize={terminal.sendResize}
          onSizeReady={(size) => {
            termSizeRef.current = size;
          }}
          terminalFactory={terminalFactory}
        />
      </div>
    </div>
  );
}

export default TerminalTab;
