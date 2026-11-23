/**
 * UI language. Every user-facing string is written as t(korean, english); the
 * language follows the browser unless the user picks one in Settings.
 */
export type Lang = 'ko' | 'en';
export type LangSetting = Lang | 'auto';

export function detectLang(): Lang {
  const l = typeof navigator !== 'undefined' ? (navigator.language ?? '') : '';
  return /^ko\b/i.test(l) ? 'ko' : 'en';
}

let current: Lang = detectLang();

export function setLang(l?: LangSetting) {
  current = !l || l === 'auto' ? detectLang() : l;
}

export function getLang(): Lang {
  return current;
}

/** The string for the current UI language. */
export function t(ko: string, en: string): string {
  return current === 'ko' ? ko : en;
}
