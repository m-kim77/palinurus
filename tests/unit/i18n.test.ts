import { describe, expect, it } from 'vitest';
import { detectLang, getLang, setLang, t } from '../../src/lib/i18n';
import { effectiveQuickPrompts, isDefaultQuickPrompts, QUICK_PROMPTS, DEFAULT_SETTINGS } from '../../src/lib/settings';

describe('i18n', () => {
  it('picks strings by the language setting and falls back to the browser language', () => {
    setLang('en');
    expect(t('안녕', 'hello')).toBe('hello');
    expect(getLang()).toBe('en');
    setLang('ko');
    expect(t('안녕', 'hello')).toBe('안녕');
    setLang('auto');
    expect(getLang()).toBe(detectLang());
    setLang(undefined);
    expect(getLang()).toBe(detectLang());
  });

  it('keeps the default quick prompts in the UI language but never touches a custom list', () => {
    setLang('en');
    expect(effectiveQuickPrompts(DEFAULT_SETTINGS)).toBe(QUICK_PROMPTS.en);
    expect(effectiveQuickPrompts({ ...DEFAULT_SETTINGS, quickPrompts: QUICK_PROMPTS.en })).toBe(QUICK_PROMPTS.en);
    setLang('ko');
    expect(effectiveQuickPrompts({ ...DEFAULT_SETTINGS, quickPrompts: QUICK_PROMPTS.en })).toBe(QUICK_PROMPTS.ko);
    const custom = ['하나', '둘'];
    expect(effectiveQuickPrompts({ ...DEFAULT_SETTINGS, quickPrompts: custom })).toBe(custom);
    expect(isDefaultQuickPrompts(custom)).toBe(false);
  });
});
