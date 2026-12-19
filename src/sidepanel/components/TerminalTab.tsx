import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { formatAgentTabStatus, MAX_AGENT_TABS } from '../../lib/browser/agent-tabs';
import { t } from '../../lib/i18n';
import { MAX_TABS_PER_ACCOUNT, type AccountCli } from '../../lib/accounts';
import { AGENT_EFFORT_LEVELS, type AttachMime, type WorkspaceMode } from '../../lib/native/protocol';
import { loadProjects } from '../../lib/projects/store';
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
  filterAgentsForWorkspace,
  isMacPlatform,
  statusWorkspaceLabel,
  workspaceModeLabel,
  MAX_HELPER_SESSIONS,
  type TerminalController,
} from '../terminal';
import { describeHelperError } from '../terminal-errors';
import { STOP_KEY } from '../terminal-keys';
import { startExtras } from '../terminal-start';
import { candidatesFor } from '../sessions/candidates-input';
import { CliProjectRow } from '../sessions/CliProjectRow';
import { CliRightsSheet } from '../sessions/CliRightsSheet';
import { withoutFolderRights } from '../sessions/applied-project';
import { startedRightsFor, type CliRightsChoice } from '../sessions/cli-start-rights';
import { useSessionStarts } from '../sessions/session-starts';
import { useEffortChoices } from '../sessions/useEffortChoices';
import type { CliTabInput } from '../sessions/cli-tabs';
import { useCliTabs } from '../sessions/useCliTabs';
import { accountLimitReason, defaultAccountId } from '../sessions/newSessionCandidates';
import { isPhotoMime, photoRefusal, toBase64, type SessionPhoto } from '../sessions/photos';
import { SessionPhotoRow } from '../sessions/SessionPhotoRow';
import { openSessionsOf, type SessionAccounts } from '../sessions/session-accounts';
import type { BridgeCard } from '../card-queue';
import { BridgeConfirmBar, CopyBlock, hasBridgeWaitingCard } from './Bridge';
import { CliConversation, type CliView } from './terminal-tab/CliConversation';
import { TerminalCanvas, type TerminalAdapter } from './TerminalCanvas';
import { TerminalVersionNotice } from './TerminalVersionNotice';
import { TerminalProtectionPrompt } from './terminal-tab/TerminalProtectionPrompt';
import { TerminalSessionLine } from './terminal-tab/TerminalSessionLine';
import { TerminalSessionTabBar } from './terminal-tab/TerminalSessionTabBar';
import { TerminalStartForm } from './terminal-tab/TerminalStartForm';
import { useDraftStarts } from './terminal-tab/useDraftStarts';
import type { CliDraft } from '../sessions/useCliScreen';
import { AgentTabsChip, TerminalAgentTabsBar, TerminalStatusBar } from './terminal-tab/TerminalStatusBars';
import { TerminalStopPrompt } from './terminal-tab/TerminalStopPrompt';
import type { SessionPop } from './terminal-tab/types';
import { useProtectionFlow, type LastStart } from './terminal-tab/useProtectionFlow';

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
  /**
   * Shown inside the Chat tab (the session screen, G1): the chat's session row lists the CLI sessions,
   * so this tab has no row of its own. `selectNonce` changes when the user picks a CLI tab in that row.
   * `draft`: the row's new-session tab on show (a CLI picked in ＋): only its own start form is shown,
   * and the running session under it stays as it is, out of sight.
   */
  embedded?: { selectNonce: number; draft?: CliDraft };
  /** A session started from that new-session tab is running: the tab gives way to the session's own. */
  onDraftStarted?: (id: string) => void;
  /** The start form of that new-session tab was cancelled: the tab goes, nothing was started. */
  onDraftClosed?: (id: string) => void;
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
  embedded,
  onDraftStarted,
  onDraftClosed,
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
  const [menu, setMenu] = useState<SessionPop>(null);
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
  const lastStartRef = useRef<LastStart | null>(null);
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
  // The new-session tab is on show: its start form only; the selected session's screen waits, untouched, out of sight.
  const shownDraft = tabsMode ? embedded?.draft : undefined;
  const drafting = !!shownDraft;
  const connected = terminal.connectionState === 'connected' && !!terminal.hello;
  const sessions = terminal.sessions;
  const session = sessions.find((s) => s.session_id === terminal.selectedSessionId) ?? null;
  const views = useRef(new Map<string, CliView>());
  const [, refreshView] = useState(0);
  const view = session ? views.current.get(session.session_id) : undefined;
  const supportsChat = terminal.hello?.conversation && terminal.conversation && !view?.rawOnly &&
    (session?.agent === 'claude' || (session?.agent === 'codex' && ['green', 'orange'].includes(session.protection?.status ?? '')));
  const chatting = !!view?.chat;
  const structured = chatting && !!supportsChat;
  const switchView = (chat: boolean) => {
    if (!session) return;
    const state = view ?? { chat, draft: '' };
    state.chat = chat;
    views.current.set(session.session_id, state);
    refreshView((n) => n + 1);
  };
  const atSessionCap = sessions.length >= MAX_HELPER_SESSIONS;
  const { startedOf, expectStarted } = useSessionStarts(sessions, !!terminal.starting, connected);
  const tabs = useCliTabs(terminal, settings.accounts, sessionAccounts.accountOf, laneOf);
  const candidates = useMemo(
    () => candidatesFor(settings, { connectionState: terminal.connectionState, hello: terminal.hello, sessions }, sessionAccounts.accountOf),
    [settings, terminal.connectionState, terminal.hello, sessions, sessionAccounts.accountOf],
  );
  const savedAccounts = settings.accounts ?? [];

  // A CLI tab picked in the chat's session row shows that session: a start form left open closes.
  const selectNonce = embedded?.selectNonce;
  useEffect(() => {
    if (selectNonce) setNewOpen(false);
  }, [selectNonce]);

  // Each new-session tab keeps its own form and its own start (useDraftStarts).
  const draftStarts = useDraftStarts({
    draft: shownDraft,
    form: { wsId: selectedWsId, agentId: selectedAgentId, accountId: selectedAccountId, rights: rightsChoice },
    applyForm: (f) => {
      setSelectedWsId(f.wsId);
      setSelectedAgentId(f.agentId);
      setSelectedAccountId(f.accountId);
      setRightsChoice(f.rights);
      setRightsOpen(false);
      setStartError(undefined);
    },
    sessions,
    onDraftStarted,
  });
  // A refused start's prompt shows only where that start came from: its own new-session tab, or the session screen.
  const ownPrompt = tabsMode && terminal.protectionPrompt && draftStarts.startOwner === shownDraft?.id ? terminal.protectionPrompt : undefined;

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
    for (const id of views.current.keys()) if (!live.has(id)) views.current.delete(id);
    const stale = Object.keys(photosRef.current).filter((id) => !live.has(id));
    if (stale.length === 0) return;
    for (const id of stale) for (const photo of photosRef.current[id] ?? []) URL.revokeObjectURL(photo.url);
    setPhotosBySession((prev) => Object.fromEntries(Object.entries(prev).filter(([id]) => live.has(id))));
  }, [runningKey]);
  useEffect(() => () => {
    for (const list of Object.values(photosRef.current)) for (const photo of list) URL.revokeObjectURL(photo.url);
  }, []);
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
  const internet = settings.terminal?.allowInternet !== false;
  const compatibleAgents = useMemo(() => {
    if (!setupWorkspace) return [];
    return filterAgentsForWorkspace(detectedAgents, setupWorkspace.mode);
  }, [detectedAgents, setupWorkspace]);

  // A chosen CLI the mode does not support is reported, not replaced by another one without a word.
  const unsupportedAgentId = useMemo(() => {
    const chosen = selectedAgentId || settings.terminal?.defaultAgent || '';
    if (!chosen || !setupWorkspace) return '';
    const detected = detectedAgents.some((a) => a.id === chosen);
    return detected && !compatibleAgents.some((a) => a.id === chosen) ? chosen : '';
  }, [selectedAgentId, settings.terminal?.defaultAgent, detectedAgents, compatibleAgents, setupWorkspace]);

  const effectiveAgentId = useMemo(() => {
    if (unsupportedAgentId) return '';
    if (selectedAgentId && compatibleAgents.some((a) => a.id === selectedAgentId)) return selectedAgentId;
    if (settings.terminal?.defaultAgent && compatibleAgents.some((a) => a.id === settings.terminal?.defaultAgent)) {
      return settings.terminal.defaultAgent;
    }
    return compatibleAgents[0]?.id ?? '';
  }, [unsupportedAgentId, selectedAgentId, compatibleAgents, settings.terminal?.defaultAgent]);

  const agentAccounts = savedAccounts.filter((a) => a.cli === effectiveAgentId);
  const effectiveAccountId = selectedAccountId === defaultAccountId(effectiveAgentId as AccountCli) || agentAccounts.some((a) => a.id === selectedAccountId)
    ? selectedAccountId
    : defaultAccountId(effectiveAgentId as AccountCli);
  const effort = efforts.get(effectiveAgentId, effectiveAccountId);

  const agentNameOf = (id: string): string => detectedAgents.find((a) => a.id === id)?.name ?? id;
  const rightsProject = rightsChoice.applied && projects.projects.find((p) => p.id === rightsChoice.applied?.projectId);
  const rightsFolderCount = rightsProject && rightsChoice.applied
    ? rightsProject.folders.filter((f) => f.path && (rightsChoice.applied?.session.rights[f.id] ?? 'off') !== 'off').length
    : 0;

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

  const handleStart = async (resume = false, restart = false) => {
    const wsId = resume || restart ? resumeWsId : effectiveWsId;
    const agentId = resume || restart ? (terminal.exited?.agent || effectiveAgentId) : effectiveAgentId;
    if (savingStartRef.current || starting || !wsId || !agentId || requiresConfirmation(wsId)) return;

    // A resumed session goes back to the account it ran on; a new one to the account picked in the form.
    // The ended session's own record has its account even after the panel was closed; the panel's notes cover the rest.
    const accountId = resume || restart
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
      draftStarts.noteStart(agentId);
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

  const protection = useProtectionFlow({
    terminal,
    prompt: ownPrompt,
    lastStartRef,
    projects,
    refreshProjects,
    sessionAccounts,
    expectStarted,
    onRepicked: (folderIds) => {
      setRightsChoice((now) => (now.applied ? { ...now, applied: withoutFolderRights(now.applied, folderIds) } : now));
      setRightsOpen(true);
    },
    onDecline: () => {
      draftStarts.declined();
      setNewOpen(true);
    },
  });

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
        // Only the raw view stages the path directly in the terminal. Chat keeps it with the draft.
        if (chatting && view) {
          view.attachments = [...(view.attachments ?? []), path];
          refreshView((n) => n + 1);
        } else terminal.sendInput(path + ' ', sid);
      } catch (e) {
        setPhotoError(e instanceof Error ? e.message : String(e));
        return;
      }
    }
  };

  const handleRemovePhoto = (sid: string, id: string) => {
    const photo = (photosRef.current[sid] ?? []).find((p) => p.id === id);
    if (!photo) return;
    const state = views.current.get(sid);
    if (state) state.attachments = state.attachments?.filter((path) => path !== photo.path);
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

  // An ended session (tabs mode) shows its bar only; the full start form comes when the user asks for other settings.
  const endedBarOnly = tabsMode && !session && !!terminal.exited && !newOpen;
  // A tab whose start waits on a refused-start prompt shows the prompt in place of its form.
  const startFormShown = connected && (drafting ? !ownPrompt : (!session || newOpen) && !endedBarOnly);
  // The selected session's own screen (its line, rows, prompts and terminal); hidden, not ended, on the new-session tab.
  const sessionUi = !drafting;

  const viewSwitch = sessionUi && session && (
    <div className="cli-switch">
      <button type="button" data-testid="cli-chat" aria-pressed={chatting} disabled={!connected}
        title={supportsChat ? t('이 세션의 최근 대화 보기', 'View recent messages for this session') : t('터미널 아래에서 메시지 작성', 'Compose below the terminal')}
        onClick={() => switchView(true)}>{supportsChat ? t('대화', 'Chat') : t('대화 입력', 'Compose')}</button>
      <button type="button" data-testid="cli-raw" aria-pressed={!chatting} onClick={() => switchView(false)}>{t('터미널', 'Terminal')}</button>
      {!supportsChat && <span>{!terminal.hello?.conversation ? t('대화 기록은 helper 업데이트 필요', 'Update helper for chat history') : t('답변은 터미널에 표시', 'Replies appear in Terminal')}</span>}
    </div>
  );

  return (
    <div className="terminal-tab" data-testid="terminal-tab">
      {tabsMode && !embedded && (connected || tabs.length > 0) && (
        <TerminalSessionTabBar
          tabs={tabs}
          candidates={candidates}
          selectedSessionId={terminal.selectedSessionId}
          menu={menu}
          setMenu={setMenu}
          selectSession={terminal.selectSession}
          closeStartForm={() => setNewOpen(false)}
          onPickCli={(cli, accountId) => {
            setSelectedAgentId(cli);
            setSelectedAccountId(accountId);
            setStartError(undefined);
            setNewOpen(true);
          }}
          openStartSetting={() => openSettings('start-with')}
        />
      )}

      {tabsMode && sessionUi && (
        <TerminalSessionLine
          viewSwitch={viewSwitch}
          session={session}
          chatting={chatting}
          terminal={terminal}
          bridge={bridge}
          menu={menu}
          setMenu={setMenu}
          modeLabel={statusModeLabel}
          workspaceLabel={statusWsLabel}
          agentLabel={activeAgentLabel}
          taskLabel={statusTaskLabel}
          startedOf={startedOf}
          thinking={sessionThinking}
          photos={shownPhotos}
          photoError={photoError}
          onInterrupt={handleInterrupt}
          onEnd={handleStopClick}
          onAttach={(files) => void handleAddPhotos(files)}
          onRemovePhoto={handleRemovePhoto}
          extras={
            <>
              {session && (startedOf.has(session.session_id) || (session.protection && session.protection.status !== 'none')) && (
                <CliProjectRow
                  compact
                  inline
                  known={startedOf.has(session.session_id)}
                  projectName={startedOf.get(session.session_id)?.projectName}
                  folderCount={startedOf.get(session.session_id)?.rights.folders.filter((f) => f.access !== 'off').length ?? 0}
                  protection={session.protection}
                  agentName={agentNameOf(session.agent)}
                />
              )}
              {((session && !chatting) || agentTabs.count > 0) && (
                <AgentTabsChip statusText={agentTabStatusText} cleaningUp={cleaningUp} agentTabCount={agentTabs.count} max={agentTabs.max} onCleanup={() => void handleCleanupTabs()} />
              )}
            </>
          }
        />
      )}

      {!tabsMode && (
        <TerminalStatusBar
          running={!!session}
          activity={terminal.activity}
          label={`${statusModeLabel} · ${statusWsLabel} · ${activeAgentLabel} · Task: ${statusTaskLabel}`}
          activeWorkspace={activeWorkspace}
          onOpenFolder={terminal.openFolder}
          onStop={handleStopClick}
        />
      )}
      {!tabsMode && sessionUi && ((session && !chatting) || agentTabs.count > 0) && (
        <TerminalAgentTabsBar statusText={agentTabStatusText} cleaningUp={cleaningUp} agentTabCount={agentTabs.count} onCleanup={() => void handleCleanupTabs()} />
      )}

      {showCollapseNotice && (
        <div className="terminal-collapse-notice" data-testid="terminal-collapse-notice" role="status">
          <span className="small">
            {t('다른 탭으로 이동하면 자동으로 접힙니다', 'Will collapse automatically when you switch to another tab')}
          </span>
        </div>
      )}

      {sessionUi && session && stopPromptSessionId === session.session_id && (
        <TerminalStopPrompt
          sessionId={session.session_id}
          running={session.activity !== 'idle'}
          agentTabCount={agentTabs.count}
          askAboutTabs={askAboutTabs}
          closeTabsPolicy={closeTabsPolicy}
          cleaningUp={cleaningUp}
          rememberChoice={rememberStopChoice}
          onRememberChange={setRememberStopChoice}
          onFinish={(id, choice, remember) => void finishStop(id, choice, remember)}
          onCancel={() => setStopPromptSessionId(null)}
        />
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

      {sessionUi && !session && terminal.exited && (
        <div className="terminal-exited-bar" data-testid="terminal-exited">
          <span className="small grow">
            {terminal.exited.reason === 'user_stopped'
              ? t('세션을 끝냈습니다.', 'You ended the session.')
              : terminal.exited.reason === 'helper_disconnected'
              ? t('헬퍼가 멈춰 세션이 끝났습니다.', 'The helper stopped, ending the session.')
              : terminal.exited.code === undefined
                ? t('세션이 끝났습니다', 'Session ended')
                : t(`세션이 끝났습니다 (코드 ${terminal.exited.code})`, `Session exited (code ${terminal.exited.code})`)}
            <br />{t('이전 출력은 읽기 전용입니다.', 'Previous output is read-only.')}
          </span>
          <button className="small-btn" data-testid="terminal-restart"
            disabled={!connected || !workspaces.some(w => w.workspace_id === resumeWsId) || starting || requiresConfirmation(resumeWsId)}
            onClick={() => void handleStart(false, true)}>{t('새로 시작', 'Restart')}</button>
          <button
            className="small-btn"
            data-testid="terminal-resume"
            disabled={!connected || !workspaces.some(w => w.workspace_id === resumeWsId) || starting || requiresConfirmation(resumeWsId)}
            onClick={() => void handleStart(true)}
          >
            {starting ? t('시작 중…', 'Starting…') : t('이어서 하기', 'Resume')}
          </button>
          {tabsMode && (
            <button className="ghost small-btn" data-testid="terminal-start-other" disabled={!connected} onClick={() => setNewOpen(true)}>
              {t('설정 바꿔 시작', 'Start with other settings')}
            </button>
          )}
          {tabsMode && (
            <button className="ghost small-btn" data-testid="terminal-dismiss-ended" onClick={() => terminal.dismissEnded(terminal.exited!.session_id)}>
              {t('닫기', 'Close')}
            </button>
          )}
        </div>
      )}

      {startFormShown && (
        <TerminalStartForm
          workspaces={workspaces}
          workspaceId={effectiveWsId}
          activeWorkspace={setupWorkspace}
          onWorkspaceChange={handleWorkspaceChange}
          addingWorkspace={!!terminal.addingWorkspace}
          addFormOpen={addingWs}
          onToggleAddForm={() => setAddingWs((v) => !v)}
          newName={newWsName}
          onNewNameChange={setNewWsName}
          newMode={newWsMode}
          onNewModeChange={setNewWsMode}
          onAddWorkspace={handleAddWorkspace}
          agents={compatibleAgents}
          agentId={effectiveAgentId}
          agentUnsupported={unsupportedAgentId !== ''}
          onAgentChange={setSelectedAgentId}
          fixedAgent={shownDraft ? { name: agentNameOf(shownDraft.cli), accountName: savedAccounts.find((a) => a.id === shownDraft.accountId)?.name } : undefined}
          accounts={agentAccounts}
          accountId={effectiveAccountId}
          onAccountChange={setSelectedAccountId}
          effort={effort}
          onEffortChange={(level) => efforts.set(effectiveAgentId, effectiveAccountId, level)}
          viewMode={viewMode}
          onViewModeChange={handleViewModeChange}
          starting={starting}
          atSessionCap={atSessionCap}
          startNeedsConfirmSetting={requiresConfirmation(effectiveWsId)}
          confirmRequired={requiresConfirmation(effectiveWsId) || (!!terminal.exited && requiresConfirmation(resumeWsId))}
          onOpenConfirmSettings={() => openSettings('confirm')}
          onStart={() => void handleStart(false)}
          onCancelNew={shownDraft ? () => onDraftClosed?.(shownDraft.id) : newOpen && sessions.length > 0 ? () => setNewOpen(false) : undefined}
          showProject={tabsMode}
          projectName={rightsProject ? rightsProject.name : undefined}
          folderCount={rightsFolderCount}
          agentName={agentNameOf(effectiveAgentId)}
          onOpenRights={() => {
            void refreshProjects();
            setRightsOpen(true);
          }}
        />
      )}

      {(terminal.lastError || startError) && (
        <div className="terminal-error-bar" data-testid="terminal-error" role="alert">
          <span className="small grow">{terminal.lastError ?? startError}</span>
          <button className="ghost small-btn" onClick={() => { terminal.clearError(); setStartError(undefined); }}>
            ✕
          </button>
        </div>
      )}

      {ownPrompt && (
        <TerminalProtectionPrompt
          prompt={ownPrompt}
          flow={protection}
          cliName={agentNameOf(lastStartRef.current?.agentId ?? effectiveAgentId)}
          starting={starting}
        />
      )}

      {tabsMode && rightsOpen && (
        <CliRightsSheet
          projects={projects}
          applied={rightsChoice.applied}
          agentName={agentNameOf(effectiveAgentId)}
          protection={ownPrompt?.status}
          pickFolder={() => terminal.pickFolder('project')}
          onApplied={(applied) => setRightsChoice({ applied })}
          onProjectsChanged={refreshProjects}
          onClose={() => setRightsOpen(false)}
        />
      )}

      {active && drawerOpen && (
        <div className="terminal-drawer" data-testid="terminal-drawer">
          <BridgeConfirmBar bridge={bridge} only={cardFilter} />
        </div>
      )}

      {sessionUi && session && <SessionPhotoRow key={session.session_id} photos={shownPhotos} onRemove={(id) => handleRemovePhoto(session.session_id, id)} />}

      {!tabsMode && viewSwitch}
      {sessionUi && structured && view && session && (
        <CliConversation key={session.session_id} id={session.session_id} name={activeAgentLabel}
          view={view} terminal={terminal} photos={shownPhotos} onAttach={(files) => void handleAddPhotos(files)} active={active} blocked={drawerOpen || !connected}
          onUnavailable={() => { view.rawOnly = true; refreshView((n) => n + 1); }} onRaw={() => switchView(false)} onStop={handleInterrupt} />
      )}
      <div style={structured || drafting ? { display: 'none' } : undefined} className={`terminal-viewport${!session && !terminal.exited ? ' terminal-viewport-idle' : ''}`}>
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
          active={active && !structured}
          autoFocus={!chatting}
          promptAgent={connected && sessionUi ? session?.agent : undefined}
          sessionId={session?.session_id ?? null}
          drawerOpen={drawerOpen}
          subscribeOutput={terminal.subscribeOutput}
          onInput={(data) => { if (session && connected) terminal.sendInput(data, session.session_id); }}
          onResize={terminal.sendResize}
          onSizeReady={(size) => {
            termSizeRef.current = size;
          }}
          terminalFactory={terminalFactory}
        />
      </div>
      {sessionUi && chatting && !structured && view && session && (
        <CliConversation key={session.session_id} composeOnly id={session.session_id} name={activeAgentLabel}
          view={view} terminal={terminal} photos={shownPhotos} onAttach={(files) => void handleAddPhotos(files)} active={active}
          blocked={drawerOpen || !connected} onRaw={() => switchView(false)} onStop={handleInterrupt} />
      )}
    </div>
  );
}

export default TerminalTab;
