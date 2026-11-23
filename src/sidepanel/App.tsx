import { useState } from 'react';
import { getLang, setLang, t } from '../lib/i18n';
import { useSettings } from '../lib/settings';
import { Automation } from './components/Automation';
import { Chat, useChat } from './components/Chat';
import { Files } from './components/Files';
import { Network } from './components/Network';
import { SettingsView } from './components/Settings';
import { Translate } from './components/Translate';
import { useDetachOnClose, useFolders, useTargetTab } from './hooks';

type Tab = 'chat' | 'auto' | 'translate' | 'network' | 'files' | 'settings';

const tabs = (): { key: Tab; label: string }[] => [
  { key: 'chat', label: t('채팅', 'Chat') },
  { key: 'auto', label: t('자동화', 'Automation') },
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
  const chat = useChat(settings, target.tab, folders);
  useDetachOnClose();

  if (!settings) return null;
  // Strings are read through t() at render time; remount everything when the language changes.
  setLang(settings.language);
  const lang = getLang();

  return (
    <div className="app" key={lang}>
      <nav className="tabs" role="tablist">
        {tabs().map((t) => (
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
        {tab === 'auto' && <Automation settings={settings} target={target} folders={folders} />}
        {tab === 'translate' && <Translate settings={settings} save={saveSettings} target={target} />}
        {tab === 'network' && <Network target={target.tab} />}
        {tab === 'files' && <Files folders={folders} reload={reloadFolders} />}
        {tab === 'settings' && <SettingsView settings={settings} save={saveSettings} />}
      </main>
    </div>
  );
}
