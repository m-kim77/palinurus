import { useEffect, useState } from 'react';
import { getLang, setLang, t } from '../lib/i18n';
import { syncAllServed } from '../lib/providers/served';
import { useSettings } from '../lib/settings';
import { Automation } from './components/Automation';
import { BridgeConfirmBar, BridgeView } from './components/Bridge';
import { useBridge } from './bridge';
import { Chat, useChat } from './components/Chat';
import { Files } from './components/Files';
import { Network } from './components/Network';
import { SettingsView } from './components/Settings';
import { Translate } from './components/Translate';
import { useDetachOnClose, useFolders, useScopeGroup, useTargetTab } from './hooks';

type Tab = 'chat' | 'auto' | 'mcp' | 'translate' | 'network' | 'files' | 'settings';

const tabs = (mcp: boolean): { key: Tab; label: string }[] => [
  { key: 'chat', label: t('채팅', 'Chat') },
  { key: 'auto', label: t('자동화', 'Automation') },
  // What Claude Code / Codex did, while Settings → MCP connection is on.
  ...(mcp ? [{ key: 'mcp' as const, label: 'MCP' }] : []),
  { key: 'translate', label: t('번역', 'Translate') },
  { key: 'network', label: t('네트워크', 'Network') },
  { key: 'files', label: t('파일', 'Files') },
  { key: 'settings', label: t('설정', 'Settings') },
];

export function App() {
  const [tab, setTab] = useState<Tab>('chat');
  const [settings, saveSettings] = useSettings();
  const target = useTargetTab();
  const [folders, reloadFolders] = useFolders();
  const chat = useChat(settings, target, folders);
  // Kept by the panel, not the service worker (which Chrome stops when idle): runs while the panel is open.
  const bridge = useBridge(settings, target, folders);
  useDetachOnClose();
  useScopeGroup(target, !!settings && settings.groupTabs !== false);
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

  return (
    <div className="app" key={lang}>
      <nav className="tabs" role="tablist">
        {tabs(bridge.enabled).map((t) => (
          <button
            key={t.key}
            role="tab"
            data-testid={`tab-${t.key}`}
            aria-selected={tab === t.key}
            className={tab === t.key ? 'active' : ''}
            onClick={() => setTab(t.key)}
          >
            {t.label}
            {t.key === 'files' && folders.length > 0 && <span className="badge">{folders.length}</span>}
            {t.key === 'mcp' && <span className={`link-dot ${bridge.status.state === 'connected' ? 'on' : ''}`} data-testid="bridge-dot" />}
          </button>
        ))}
      </nav>
      <BridgeConfirmBar bridge={bridge} />
      <main className="content">
        {/* Chat and Automation stay mounted while hidden: a run in progress, its results and an unsent draft must survive a look at another tab. */}
        <div className="panel" style={{ display: tab === 'chat' ? 'contents' : 'none' }}>
          <Chat chat={chat} settings={settings} saveSettings={saveSettings} target={target} openSettings={() => setTab('settings')} />
        </div>
        <div className="panel" style={{ display: tab === 'auto' ? 'contents' : 'none' }}>
          <Automation settings={settings} target={target} folders={folders} />
        </div>
        {tab === 'mcp' && bridge.enabled && <BridgeView bridge={bridge} openSettings={() => setTab('settings')} />}
        {tab === 'translate' && <Translate settings={settings} save={saveSettings} target={target} />}
        {tab === 'network' && <Network target={target.tab} />}
        {tab === 'files' && <Files folders={folders} reload={reloadFolders} />}
        {tab === 'settings' && <SettingsView settings={settings} save={saveSettings} bridge={bridge} />}
      </main>
    </div>
  );
}
