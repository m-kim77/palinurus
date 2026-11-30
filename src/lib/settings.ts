import { useEffect, useState } from 'react';
import { loadSettings, normalizeSettings, saveSettings, SETTINGS_KEY, type Settings } from './settings-store';

export * from './settings-store';

/** React hook with live updates (other panels / tests writing storage). */
export function useSettings(): [Settings | null, (s: Settings) => Promise<void>] {
  const [settings, setSettings] = useState<Settings | null>(null);
  useEffect(() => {
    loadSettings().then(setSettings);
    const onChange = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'local' && changes[SETTINGS_KEY]) setSettings(normalizeSettings(changes[SETTINGS_KEY].newValue));
    };
    chrome.storage.onChanged.addListener(onChange);
    return () => chrome.storage.onChanged.removeListener(onChange);
  }, []);
  const update = async (s: Settings) => {
    setSettings(s);
    await saveSettings(s);
  };
  return [settings, update];
}
