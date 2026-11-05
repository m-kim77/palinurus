import { useState } from 'react';
import { useSettings } from '../lib/settings';
import { Chat, useChat } from './components/Chat';
import { Files } from './components/Files';
import { Network } from './components/Network';
import { SettingsView } from './components/Settings';
import { useDetachOnClose, useFolders, useTargetTab } from './hooks';

type Tab = 'chat' | 'network' | 'files' | 'settings';

const TABS: { key: Tab; label: string }[] = [
  { key: 'chat', label: '채팅' },
  { key: 'network', label: '네트워크' },
  { key: 'files', label: '파일' },
  { key: 'settings', label: '설정' },
];

export function App() {
  const [tab, setTab] = useState<Tab>('chat');
  const [settings, saveSettings] = useSettings();
  const target = useTargetTab();
  const [folders, reloadFolders] = useFolders();
  const chat = useChat(settings, target.tab, folders);
  useDetachOnClose();

  if (!settings) return null;

  return (
    <div className="app">
      <nav className="tabs" role="tablist">
        {TABS.map((t) => (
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
          </button>
        ))}
      </nav>
      <main className="content">
        {tab === 'chat' && <Chat chat={chat} settings={settings} saveSettings={saveSettings} target={target} openSettings={() => setTab('settings')} />}
        {tab === 'network' && <Network target={target.tab} />}
        {tab === 'files' && <Files folders={folders} reload={reloadFolders} />}
        {tab === 'settings' && <SettingsView settings={settings} save={saveSettings} />}
      </main>
    </div>
  );
}
