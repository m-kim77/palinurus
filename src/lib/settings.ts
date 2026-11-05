import { useEffect, useState } from 'react';
import type { ProviderConfig } from './providers/types';

export interface Settings {
  providers: ProviderConfig[];
  activeProviderId?: string;
  maxSteps: number;
  /** Attach the current page snapshot to every user message. */
  autoAttachPage: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  providers: [],
  maxSteps: 25,
  autoAttachPage: true,
};

const KEY = 'settings';

export async function loadSettings(): Promise<Settings> {
  const r = await chrome.storage.local.get(KEY);
  return { ...DEFAULT_SETTINGS, ...((r[KEY] as Partial<Settings>) ?? {}) };
}

export async function saveSettings(s: Settings) {
  await chrome.storage.local.set({ [KEY]: s });
}

export function activeProvider(s: Settings): ProviderConfig | undefined {
  return s.providers.find((p) => p.id === s.activeProviderId) ?? s.providers[0];
}

/** React hook with live updates (other panels / tests writing storage). */
export function useSettings(): [Settings | null, (s: Settings) => Promise<void>] {
  const [settings, setSettings] = useState<Settings | null>(null);
  useEffect(() => {
    loadSettings().then(setSettings);
    const onChange = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'local' && changes[KEY]) setSettings({ ...DEFAULT_SETTINGS, ...(changes[KEY].newValue as Partial<Settings>) });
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
