// Settings types and storage, without React, so the service worker and the
// translation content script can use them too. The React hook lives in settings.ts.
import { getLang, type Lang, type LangSetting } from './i18n';
import type { ProviderConfig } from './providers/types';
import type { EngineSetting, RegionSetting, WebOptions } from './web/search';

export interface WebSettings {
  /** Give the chat's AI the web_search tool (default on). */
  enabled?: boolean;
  /** 'auto' = DuckDuckGo, Bing, Google (background tab), then Wikipedia; a SearXNG address or Brave key set below goes first. */
  engine?: EngineSetting;
  /** 'auto' = from the query's script (Hangul → Korea). */
  region?: RegionSetting;
  /** A SearXNG instance, e.g. http://localhost:8080. */
  searxngUrl?: string;
  /** Brave Search API subscription token. */
  braveKey?: string;
  /** Results per search (default 5). */
  results?: number;
  /** Sites never shown or read: one domain per line. */
  blocked?: string;
  /** Search Google in a background tab when the other engines fail (default on). */
  useTabs?: boolean;
  /** Google's address, e.g. https://www.google.co.kr (tests point it at a local page). */
  googleUrl?: string;
  /** Local or intranet hosts web_search may read anyway, one per line (an internal wiki). */
  allowHosts?: string;
}

export type TranslateMode = 'dual' | 'replace';
export type TranslateStyle = 'plain' | 'dim' | 'underline' | 'highlight';
export type TranslateEngine = 'llm' | 'chrome';
/** How the model writes image text boxes: auto-detect, 0–1000 of the image size, or pixels of the sent image. */
export type BoxFormat = 'auto' | 'norm1000' | 'pixel';

export interface SiteRule {
  /** Translate the page text whenever a page of this site loads. */
  text?: boolean;
  /** Translate the text in images (comics, screenshots) whenever a page of this site loads. */
  images?: boolean;
}

export interface TranslateSettings {
  /** Target language code (see languages.ts); unset = the UI language. */
  target?: string;
  /** dual = original with the translation under it, replace = translation only. */
  mode?: TranslateMode;
  style?: TranslateStyle;
  /** 'llm' = the connected model; 'chrome' = Chrome's on-device translator when it has the language pair. */
  engine?: TranslateEngine;
  /** Model connection for page text; unset = the chat's model. */
  textProviderId?: string;
  /** Model connection for images; unset = the first vision connection, else the chat's model. */
  imageProviderId?: string;
  /** Lines like "Luffy = 루피" that the model must follow. */
  glossary?: string;
  /** Hostname → what to translate automatically on that site. */
  sites?: Record<string, SiteRule>;
  /** Images smaller than this (CSS px, either side) are skipped. */
  imageMinSize?: number;
  /** Longest side of each image piece sent to the model, in pixels. */
  imageMaxSide?: number;
  boxFormat?: BoxFormat;
}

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
  /** Chat: plan long requests and do them step by step, each step in a fresh conversation (default on). */
  splitTasks?: boolean;
  translate?: TranslateSettings;
  web?: WebSettings;
}

const lines = (v: string | undefined) =>
  (v ?? '')
    .split(/[\n,]/)
    .map((l) => l.trim())
    .filter(Boolean);

export function webEnabled(s: Settings): boolean {
  return s.web?.enabled !== false;
}

/** What the web_search tool runs with, or undefined when it is turned off. */
export function webToolOptions(s: Settings): WebOptions | undefined {
  if (!webEnabled(s)) return undefined;
  const w = s.web ?? {};
  return {
    engine: w.engine ?? 'auto',
    region: w.region ?? 'auto',
    searxngUrl: w.searxngUrl?.trim() || undefined,
    braveKey: w.braveKey?.trim() || undefined,
    results: w.results,
    useTabs: w.useTabs !== false,
    googleUrl: w.googleUrl?.trim() || undefined,
    blocked: lines(w.blocked),
    allowHosts: lines(w.allowHosts),
  };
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

export const SETTINGS_KEY = 'settings';

export async function loadSettings(): Promise<Settings> {
  const r = await chrome.storage.local.get(SETTINGS_KEY);
  return { ...DEFAULT_SETTINGS, ...((r[SETTINGS_KEY] as Partial<Settings>) ?? {}) };
}

export async function saveSettings(s: Settings) {
  await chrome.storage.local.set({ [SETTINGS_KEY]: s });
}

export function activeProvider(s: Settings): ProviderConfig | undefined {
  return s.providers.find((p) => p.id === s.activeProviderId) ?? s.providers[0];
}
