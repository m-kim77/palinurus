import { useEffect, useState } from 'react';
import { getLang, type Lang, type LangSetting } from './i18n';
import type { ProviderConfig } from './providers/types';

export interface Settings {
  providers: ProviderConfig[];
  activeProviderId?: string;
  maxSteps: number;
  /** Attach the current page snapshot to every user message. */
  autoAttachPage: boolean;
  /** One-click prompts shown above the chat composer. */
  quickPrompts: string[];
  /** UI language; 'auto' follows the browser. */
  language?: LangSetting;
  /** Chat: ask before the AI clicks pay/buy/delete/send controls (default on). Automation runs are unattended and never ask. */
  confirmRisky?: boolean;
}

export const QUICK_PROMPTS: Record<Lang, string[]> = {
  ko: [
    '이 페이지를 3줄로 요약해줘',
    '이 페이지의 주요 항목(이름, 가격/날짜, 링크 등)을 표로 정리해줘',
    '이 페이지의 링크를 모두 점검해서 깨진 링크가 있는지 알려줘',
    '이 페이지의 접근성 문제를 점검해줘',
    '이 페이지의 버튼을 하나씩 눌러보고 오류(오류 메시지, JavaScript 오류, 4xx/5xx 응답)가 있는지 확인해줘. 되돌릴 수 없는 동작은 하지 마.',
    '이 폼을 채워줘: ',
  ],
  en: [
    'Summarize this page in 3 lines',
    'Put the main items on this page (name, price/date, link, …) in a table',
    'Check every link on this page and tell me which ones are broken',
    'Check this page for accessibility problems',
    'Click each button on this page one by one and report any errors (error messages, JavaScript errors, 4xx/5xx responses). Skip anything that cannot be undone.',
    'Fill in this form: ',
  ],
};
export const DEFAULT_QUICK_PROMPTS = QUICK_PROMPTS.ko;

/** True when the list is one of the built-in defaults (so it may follow the UI language). */
export function isDefaultQuickPrompts(list: string[]) {
  return Object.values(QUICK_PROMPTS).some((d) => d.join('\n') === list.join('\n'));
}

/** The user's own quick prompts, or the defaults for the current UI language. */
export function effectiveQuickPrompts(s: Settings): string[] {
  return isDefaultQuickPrompts(s.quickPrompts) ? QUICK_PROMPTS[getLang()] : s.quickPrompts;
}

export const DEFAULT_SETTINGS: Settings = {
  providers: [],
  maxSteps: 25,
  autoAttachPage: true,
  quickPrompts: DEFAULT_QUICK_PROMPTS,
  language: 'auto',
  confirmRisky: true,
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
