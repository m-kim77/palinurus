import { lazy, Suspense, useEffect, useState } from 'react';
import { useChatLane } from './chat-lane-tabs';
import { getLang, setLang, t } from '../lib/i18n';
import { syncAllServed } from '../lib/providers/served';
import { loadSavedRequests, type SavedRequests } from '../lib/netruns/store';
import { backgroundGroupLabel, isBackgroundTabMode, resolveBackgroundGroupStatus } from '../lib/browser/agent-tabs';
import { activeProvider, terminalViewMode, useSettings } from '../lib/settings';
import { AutomationTab } from './components/AutomationTab';
import { AutoAllowBar } from './components/autoallow/AutoAllow';
import { autoAllow } from '../lib/autoallow/store';
import { BridgeConfirmBar, hasBridgeWaitingCard } from './components/Bridge';
import { useBridge } from './bridge';
import { Chat, ChatApproval, useChat } from './components/Chat';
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
  useTargetTab,
  type TargetTab,
} from './hooks';
import { useTerminal } from './terminal';
import { usePanelLanes } from './lanes';
import { useLaneTarget } from './lane-target';
import { terminalNotificationKey } from '../lib/native/notifications';

const LazyTerminalTab = lazy(() => import('./components/TerminalTab'));

type Tab = 'chat' | 'terminal' | 'auto' | 'network' | 'settings';

/** Terminal and Developer tools tabs are shown only to those who switched them on. */
const tabs = (showTerminal: boolean, showDevtools: boolean): { key: Tab; label: string }[] => [
  { key: 'chat', label: t('채팅', 'Chat') },
  ...(showTerminal ? [{ key: 'terminal' as const, label: t('터미널', 'Terminal') }] : []),
  { key: 'auto', label: t('자동화', 'Automation') },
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
  // The viewed tab, for the other top tabs (automation, developer tools, translate).
  const viewTarget = useTargetTab();
  // The panel's lanes (workspaces §3): one store while the panel is open. The chat works in its
  // own lane, each MCP session in its own.
  const lanes = usePanelLanes();
  const chatLane = useChatLane(lanes, settings ? activeProvider(settings)?.name : undefined);
  const chatTarget = useLaneTarget(lanes, chatLane.id, { pinned: chatLane.pinned });
  // The other top tabs act on the chat's first picked tab, else the viewed one, as before lanes.
  const target: TargetTab = { ...viewTarget, tab: chatTarget.tab };
  const agentTabs = useAgentTabs(lanes);
  const [folders, reloadFolders] = useFolders();
  const chat = useChat(settings, chatTarget, folders, chatLane);
  // Kept by the panel, not the service worker (which Chrome stops when idle): runs while the panel is open.
  const terminal = useTerminal(!!settings?.terminal?.enabled);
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
      setTab('terminal');
      setNotifiedSessionId(undefined);
    }
  }, [notifiedSessionId, settings?.terminal?.enabled, terminal.session?.session_id]);
  const bridge = useBridge(settings, chatTarget, folders, lanes, agentTabs, terminal);
  useDetachOnClose();
  // The auto-allow rule another panel (or this one, before it was closed) switched on, and its countdown.
  useEffect(() => {
    // Unreadable storage leaves auto-allow off: everything is asked about, as without a rule.
    autoAllow.init().catch(() => undefined);
  }, []);
  useInterceptGuard(target.tab?.id, !!settings?.showDevtools);
  const work = useActivity();
  const chatActive = chat.running || work.some((w) => w.source === 'chat');
  const mcpRunning = work.some((w) => w.source === 'mcp');
  const bgModeActive = isBackgroundTabMode({
    terminalEnabled: !!settings?.terminal?.enabled,
    viewMode: settings ? terminalViewMode(settings) : 'background',
    hasTerminalSession: !!terminal.session,
    hasTerminalExited: !!terminal.exited && (agentTabs.count > 0 || lanes.tabs.length > 0),
    terminalTabActive: chosenTab === 'terminal',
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
    chatTarget,
    !!settings && settings.groupTabs !== false,
    bgModeActive,
    // Taken out of a group by the user: the group's lane has let go of it already (useScopeGroup).
    (id) => agentTabs.unregister(id),
    lanes,
    work,
    backgroundStatus ? backgroundGroupLabel(backgroundStatus) : null,
    chatLane.id,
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
      : chosenTab === 'terminal' && !showTerminal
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

  return (
    <div className="app" key={lang}>
      <div className="tabbar">
        <nav className="tabs" role="tablist">
          {tabs(showTerminal, showDevtools).map((item) => (
            <button
              key={item.key}
              role="tab"
              data-testid={`tab-${item.key}`}
              aria-selected={tab === item.key}
              className={tab === item.key ? 'active' : ''}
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
      {tab !== 'terminal' && <BridgeConfirmBar bridge={bridge} />}
      {tab !== 'chat' && <ChatApproval chat={chat} />}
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
          <Chat
            active={tab === 'chat'}
            chat={chat}
            settings={settings}
            saveSettings={saveSettings}
            target={chatTarget}
            folders={folders}
            reloadFolders={reloadFolders}
            openSettings={openSettingsAt}
          />
        </div>
        {showTerminal && (
          <div className="panel" style={{ display: tab === 'terminal' ? 'contents' : 'none' }}>
            <Suspense fallback={<div className="empty">{t('터미널 불러오는 중…', 'Loading terminal…')}</div>}>
              <LazyTerminalTab
                active={tab === 'terminal'}
                settings={settings}
                saveSettings={saveSettings}
                terminal={terminal}
                bridge={bridge}
                agentTabs={agentTabs}
                collapseDeferred={collapseDeferred}
                openSettings={openSettingsAt}
              />
            </Suspense>
          </div>
        )}
        <div className="panel" style={{ display: tab === 'auto' ? 'contents' : 'none' }}>
          <AutomationTab tabVisible={tab === 'auto'} settings={settings} target={target} folders={folders} onViewRequests={viewSavedRequests} onOpenModels={() => openSettingsAt('models')} />
        </div>
        {tab === 'network' && <DevTools target={target.tab} settings={settings} save={saveSettings} saved={savedRequests} onCloseSaved={closeSavedRequests} view={devView} onView={setDevView} />}
        {tab === 'settings' && (
          <SettingsView
            settings={settings}
            save={saveSettings}
            bridge={bridge}
            terminal={terminal}
            target={target}
            folders={folders}
            reloadFolders={reloadFolders}
            initialSection={settingsSection}
            onSectionScrolled={() => setSettingsSection(null)}
          />
        )}
      </main>
    </div>
  );
}
