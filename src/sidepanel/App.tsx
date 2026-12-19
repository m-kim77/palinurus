import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { getLang, setLang, t } from '../lib/i18n';
import { syncAllServed } from '../lib/providers/served';
import { loadSavedRequests, type SavedRequests } from '../lib/netruns/store';
import { backgroundGroupLabel, isBackgroundTabMode, resolveBackgroundGroupStatus } from '../lib/browser/agent-tabs';
import { terminalViewMode, useSettings } from '../lib/settings';
import { chatViewGroupBases } from '../lib/lane';
import { AutomationTab } from './components/AutomationTab';
import { AutoAllowBar } from './components/autoallow/AutoAllow';
import { autoAllow } from '../lib/autoallow/store';
import { BridgeConfirmBar, hasBridgeWaitingCard } from './components/Bridge';
import { useBridge } from './bridge';
import { ChatApproval } from './components/Chat';
import { DevTools, type DevView } from './components/DevTools';
import { InterceptBar, useInterceptGuard } from './components/devtools/InterceptView';
import { SettingsView } from './components/Settings';
import { ActivityBar } from './components/activity/ActivityBar';
import {
  useActivity,
  useActivityDisplay,
  useAgentTabs,
  useDetachOnClose,
  useFolders,
  useScopeGroup,
  type ViewTarget,
} from './hooks';
import { useTerminal } from './terminal';
import { usePanelLanes } from './lanes';
import { ChatSessionHost } from './sessions/ChatSessionHost';
import { useSessionAccounts } from './sessions/session-accounts';
import type { StartRequest } from './components/TerminalTab';
import type { AccountCli } from '../lib/accounts';
import { useChatViews, useViewTargets } from './sessions/chat-views';
import { laneOfTerminalSession } from './sessions/screen-model';
import { useSessionScreen } from './sessions/useSessionScreen';
import { useCliScreen } from './sessions/useCliScreen';
import { useCliTabs } from './sessions/useCliTabs';
import { tabIdOf } from './sessions/cli-tabs';
import { TerminalMovedNotice } from './sessions/TerminalMovedNotice';
import { WaitingStrip } from './sessions/WaitingStrip';
import { terminalNotificationKey } from '../lib/native/notifications';

const LazyTerminalTab = lazy(() => import('./components/TerminalTab'));

type Tab = 'chat' | 'terminal' | 'auto' | 'network' | 'settings';

/** Terminal and Developer tools tabs are shown only to those who switched them on. */
const tabs = (showTerminal: boolean, showDevtools: boolean): { key: Tab; label: string }[] => [
  { key: 'chat', label: t('채팅', 'Chat') },
  ...(showTerminal ? [{ key: 'terminal' as const, label: t('터미널', 'Terminal') }] : []),
  ...(showDevtools ? [{ key: 'network' as const, label: t('개발자 도구', 'Dev tools') }] : []),
  { key: 'settings', label: t('설정', 'Settings') },
];

export function App() {
  const [chosenTab, setTab] = useState<Tab>('chat');
  const [notifiedSessionId, setNotifiedSessionId] = useState<string>();
  const [settingsSection, setSettingsSection] = useState<string | null>(null);
  const [devView, setDevView] = useState<DevView>('network');
  /** Requests kept from an automation case, opened from its result row ('missing' once they were deleted). */
  const [savedRequests, setSavedRequests] = useState<SavedRequests | 'missing' | null>(null);
  const [settings, saveSettings] = useSettings();
  // The panel's lanes (workspaces §3): one store while the panel is open. Each conversation tab
  // (view) of the chat works in its own lane, each MCP session in its own.
  const lanes = usePanelLanes();
  // The views' chats live in ChatSessionHost; the rest of the panel reads them from here.
  const views = useChatViews();
  // The shown view's target (the bridge's picks and viewed tab) and the first view's (the chat's group).
  const { shown: chatTarget, first: firstTarget } = useViewTargets(views);
  const firstLane = views.primary()?.lane.id;
  // The other top tabs act on the shown chat's first picked tab, else the viewed one, as before lanes.
  const target: ViewTarget = { tab: chatTarget.tab };
  const agentTabs = useAgentTabs(lanes);
  const [folders, reloadFolders] = useFolders();
  const chats = views.all();
  // Kept by the panel, not the service worker (which Chrome stops when idle): runs while the panel is open.
  const terminal = useTerminal(!!settings?.terminal?.enabled);
  // Which account each CLI session runs on, and a CLI picked in the Chat tab's ＋ menu or first-start screen (it opens the Terminal tab's start form).
  const sessionAccounts = useSessionAccounts(terminal.sessions, !!terminal.starting, terminal.reportAccount);
  // G1: with the session screen on, a CLI session's terminal is shown in the Chat tab, under the session row; there is no Terminal top tab.
  const cliScreen = useCliScreen({ embedded: !!settings?.sessionScreen && !!settings?.terminal?.enabled, showTop: setTab, selectSession: terminal.selectSession });
  const openTerminal = cliScreen.open;
  const [startRequest, setStartRequest] = useState<StartRequest>();
  const startDraft = cliScreen.startDraft;
  // With the terminal in the Chat tab, a CLI picked in ＋ gets a new-session tab of its own; else the Terminal tab's start form opens on it.
  const startCli = useCallback((cli: AccountCli, accountId: string) => {
    if (cliScreen.embedded) return startDraft(cli, accountId);
    setStartRequest((prev) => ({ cli, accountId, nonce: (prev?.nonce ?? 0) + 1 }));
    openTerminal();
  }, [cliScreen.embedded, startDraft, openTerminal]);
  const startHandled = useCallback(() => setStartRequest(undefined), []);
  useEffect(() => {
    const storage = chrome.storage.session;
    if (!storage || !chrome.windows?.getCurrent) return;
    let key: string | undefined;
    let stopped = false;
    const receive = (value: unknown) => {
      if (stopped || !key || typeof value !== 'string') return;
      setNotifiedSessionId(value);
      void storage.remove(key).catch(() => {});
    };
    const changed = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'session' && key) receive(changes[key]?.newValue);
    };
    void chrome.windows.getCurrent().then(async ({ id }) => {
      if (stopped || id === undefined) return;
      key = terminalNotificationKey(id);
      chrome.storage.onChanged.addListener(changed);
      receive((await storage.get(key))[key]);
    }).catch(() => {});
    return () => {
      stopped = true;
      chrome.storage.onChanged.removeListener(changed);
    };
  }, []);
  useEffect(() => {
    if (notifiedSessionId && settings?.terminal?.enabled && terminal.session?.session_id === notifiedSessionId) {
      openTerminal();
      setNotifiedSessionId(undefined);
    }
  }, [notifiedSessionId, settings?.terminal?.enabled, terminal.session?.session_id, openTerminal]);
  const bridge = useBridge(settings, chatTarget, folders, lanes, agentTabs, terminal);
  // The session screen (behind its setting): the session tab row's state, the waiting strip, the cards of each screen, and following the tab the user switches to.
  // A CLI session's lane (known from its first confirmed call) gives its tab the lane's colour and number.
  const cliLaneOf = (sessionId: string) => {
    const lane = lanes.store.get(laneOfTerminalSession(bridge.records, sessionId, (s) => lanes.store.laneOfTerminalSession(s)) ?? '');
    return lane && { color: lane.color, number: lane.number };
  };
  // The top tab as the session screen sees it: the terminal screen in the Chat tab counts as the terminal.
  const terminalOnScreen = cliScreen.embedded ? chosenTab === 'chat' && cliScreen.shown : chosenTab === 'terminal';
  const screenTop = terminalOnScreen ? 'terminal' : chosenTab === 'terminal' ? 'chat' : chosenTab;
  const hideTerminal = cliScreen.hide;
  const showScreenTop = useCallback(
    (top: 'chat' | 'terminal') => {
      if (top === 'terminal') return openTerminal();
      hideTerminal();
      setTab(top);
    },
    [openTerminal, hideTerminal],
  );
  const screen = useSessionScreen({ enabled: !!settings?.sessionScreen, lanes, views, bridge, terminal, top: screenTop, showTop: showScreenTop, notify: settings?.notifyWaits !== false });
  const cliTabs = useCliTabs(terminal, settings?.accounts, sessionAccounts.accountOf, cliLaneOf);
  useDetachOnClose();
  // The auto-allow rule another panel (or this one, before it was closed) switched on, and its countdown.
  useEffect(() => {
    // Unreadable storage leaves auto-allow off: everything is asked about, as without a rule.
    autoAllow.init().catch(() => undefined);
  }, []);
  useInterceptGuard(target.tab?.id, !!settings?.showDevtools);
  const work = useActivity();
  const chatActive = chats.some((v) => v.chat.running) || work.some((w) => w.source === 'chat');
  const mcpRunning = work.some((w) => w.source === 'mcp');
  const bgModeActive = isBackgroundTabMode({
    terminalEnabled: !!settings?.terminal?.enabled,
    viewMode: settings ? terminalViewMode(settings) : 'background',
    hasTerminalSession: !!terminal.session,
    hasTerminalExited: !!terminal.exited && (agentTabs.count > 0 || lanes.tabs.length > 0),
    terminalTabActive: terminalOnScreen,
    chatActive,
  });
  const backgroundStatus = bgModeActive
    ? resolveBackgroundGroupStatus({
        hasWaitingCard: hasBridgeWaitingCard(bridge),
        terminalSession: terminal.session,
        terminalActivity: terminal.activity,
        terminalTaskStatus: terminal.task?.status ?? null,
        terminalExited: !!terminal.exited,
        mcpRunning,
        browserWaiting: !!terminal.browserWaiting,
      })
    : null;
  const { collapseDeferred } = useScopeGroup(
    firstTarget,
    !!settings && settings.groupTabs !== false,
    bgModeActive,
    // Taken out of a group by the user: the group's lane has let go of it already (useScopeGroup).
    (id) => agentTabs.unregister(id),
    lanes,
    work,
    backgroundStatus ? backgroundGroupLabel(backgroundStatus) : null,
    firstLane,
    chatViewGroupBases(lanes.store, firstLane),
    screen?.waits ?? [],
  );
  useActivityDisplay(settings, work, backgroundStatus);
  // Local servers serve what is loaded in their own app (Unsloth Studio, LM Studio, Ollama):
  // the connections follow it when the panel opens and whenever the user comes back to it.
  useEffect(() => {
    const sync = () => {
      if (document.visibilityState === 'visible') syncAllServed().catch(() => {});
    };
    sync();
    document.addEventListener('visibilitychange', sync);
    // The panel stays visible while the user loads a model in the other app; clicking back counts too.
    window.addEventListener('focus', sync);
    return () => {
      document.removeEventListener('visibilitychange', sync);
      window.removeEventListener('focus', sync);
    };
  }, []);

  if (!settings) return null;
  // Strings are read through t() at render time; remount everything when the language changes.
  setLang(settings.language);
  const lang = getLang();
  const showTerminal = !!settings.terminal?.enabled;
  const showDevtools = !!settings.showDevtools;
  // Switching a tab off while it is open leaves nothing to show there.
  const tab: Tab =
    chosenTab === 'network' && !showDevtools && !savedRequests
      ? 'chat'
      : chosenTab === 'terminal' && (!showTerminal || cliScreen.embedded)
        ? 'chat'
        : chosenTab;

  const viewSavedRequests = async (id: string) => {
    const set = await loadSavedRequests(id).catch(() => null);
    setSavedRequests(set ?? 'missing');
    setTab('network');
  };
  const closeSavedRequests = () => {
    setSavedRequests(null);
    setTab('auto');
  };

  const openSettingsAt = (section?: string) => {
    setSavedRequests(null);
    setTab('settings');
    setSettingsSection(section ?? null);
  };

  const terminalEl = showTerminal && (
    <Suspense fallback={<div className="empty">{t('터미널 불러오는 중…', 'Loading terminal…')}</div>}>
      <LazyTerminalTab
        active={cliScreen.embedded ? tab === 'chat' && cliScreen.shown : tab === 'terminal'}
        settings={settings}
        saveSettings={saveSettings}
        terminal={terminal}
        bridge={bridge}
        agentTabs={agentTabs}
        collapseDeferred={collapseDeferred}
        openSettings={openSettingsAt}
        cardFilter={screen?.cardsFor(laneOfTerminalSession(bridge.records, terminal.selectedSessionId, (s) => lanes.store.laneOfTerminalSession(s)))}
        sessionAccounts={sessionAccounts}
        startRequest={cliScreen.embedded ? undefined : startRequest}
        onStartRequestHandled={startHandled}
        laneOf={cliLaneOf}
        embedded={cliScreen.embedded ? { selectNonce: cliScreen.selectNonce, draft: cliScreen.shownDraft } : undefined}
        onDraftStarted={cliScreen.draftStarted}
        onDraftClosed={cliScreen.closeDraft}
      />
    </Suspense>
  );

  const selectedTab = tab === 'auto' ? 'settings' : tab;
  return (
    <div className="app" data-sessions={settings.sessionScreen || undefined} key={lang}>
      <div className="tabbar">
        <nav className="tabs" role="tablist">
          {tabs(showTerminal && !cliScreen.embedded, showDevtools).map((item) => (
            <button
              key={item.key}
              role="tab"
              data-testid={`tab-${item.key}`}
              aria-selected={selectedTab === item.key}
              className={selectedTab === item.key ? 'active' : ''}
              onClick={() => {
                setTab(item.key);
                // Saved requests are a visit from a result row; any tab press ends it and Developer tools is live again.
                setSavedRequests(null);
                if (item.key !== 'settings') setSettingsSection(null);
              }}
            >
              {item.label}
            </button>
          ))}
        </nav>
        {screen && <WaitingStrip items={screen.strip} onGo={screen.goTo} />}
        {bridge.enabled && (
          <button
            className="mcp-pill"
            data-testid="bridge-indicator"
            title={t('MCP 연결 로그 보기 (설정 → MCP)', 'View MCP activity log (Settings → MCP)')}
            onClick={() => openSettingsAt('mcp')}
          >
            <span className={`link-dot ${bridge.status.state === 'connected' ? 'on' : ''}`} data-testid="bridge-dot" />
            MCP
          </button>
        )}
      </div>
      {/* With the session screen on a card is answered only on its own session's screen; the top bar's chip just goes there (workspaces §7.1). */}
      {!screen && tab !== 'terminal' && <BridgeConfirmBar bridge={bridge} />}
      {!screen && tab !== 'chat' && chats.map((v) => <ChatApproval key={v.view} chat={v.chat} />)}
      <ActivityBar work={work} tabs={[...chatTarget.scope, ...(chatTarget.viewing ? [chatTarget.viewing] : [])]} />
      <InterceptBar
        onOpen={() => {
          setSavedRequests(null);
          setDevView('intercept');
          setTab('network');
        }}
      />
      <AutoAllowBar onOpen={() => openSettingsAt('autoallow')} />
      <main className="content">
        {/* Chat and Automation stay mounted while hidden: a run in progress, its results and an unsent draft must survive a look at another tab. */}
        <div className="panel" style={{ display: tab === 'chat' ? 'contents' : 'none' }}>
          <TerminalMovedNotice show={cliScreen.embedded} />
          <ChatSessionHost
            views={views}
            lanes={lanes}
            enabled={!!settings.sessionScreen}
            screen={screen}
            cli={{
              terminal,
              accountOf: sessionAccounts.accountOf,
              onStart: startCli,
              view: cliScreen.embedded
                ? {
                    tabs: cliTabs, shown: cliScreen.shown, activeTabId: terminal.selectedSessionId == null ? undefined : tabIdOf(terminal.selectedSessionId), show: cliScreen.openSession, hide: cliScreen.hide,
                    drafts: cliScreen.drafts, shownDraftId: cliScreen.shownDraft?.id, showDraft: cliScreen.showDraft, closeDraft: cliScreen.closeDraft,
                  }
                : undefined,
            }}
            active={tab === 'chat'}
            settings={settings}
            saveSettings={saveSettings}
            folders={folders}
            reloadFolders={reloadFolders}
            openSettings={openSettingsAt}
          />
          {cliScreen.embedded && (
            <div className="cli-screen" data-testid="cli-screen" style={{ display: cliScreen.shown ? 'contents' : 'none' }}>
              {terminalEl}
            </div>
          )}
        </div>
        {!cliScreen.embedded && showTerminal && (
          <div className="panel" style={{ display: tab === 'terminal' ? 'contents' : 'none' }}>
            {terminalEl}
          </div>
        )}
        <div className="settings sub" data-testid="settings-screen-auto" style={{ display: tab === 'auto' ? 'flex' : 'none' }}>
          {tab === 'auto' && (
            <div className="sub-head">
              <button className="back" data-testid="settings-back" onClick={() => openSettingsAt()}>‹ {t('설정', 'Settings')}</button>
              <h3 className="sub-title">{t('자동화', 'Automation')}</h3>
            </div>
          )}
          <AutomationTab tabVisible={tab === 'auto'} settings={settings} target={target} folders={folders} onViewRequests={viewSavedRequests} onOpenModels={() => openSettingsAt('models')} />
        </div>
        {tab === 'network' && <DevTools target={target.tab} settings={settings} save={saveSettings} saved={savedRequests} onCloseSaved={closeSavedRequests} view={devView} onView={setDevView} />}
        {tab === 'settings' && (
          <SettingsView
            onOpenAutomation={() => setTab('auto')}
            settings={settings}
            save={saveSettings}
            bridge={bridge}
            terminal={terminal}
            target={target}
            folders={folders}
            lanes={lanes}
            reloadFolders={reloadFolders}
            initialSection={settingsSection}
            onSectionScrolled={() => setSettingsSection(null)}
          />
        )}
      </main>
    </div>
  );
}
