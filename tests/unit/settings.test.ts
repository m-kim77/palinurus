import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, effectiveQuickPrompts, normalizeSettings, validSettingsFields } from '../../src/lib/settings-store';

describe('normalizeSettings', () => {
  it('clamps the resend rate and cap', () => {
    expect(normalizeSettings({ resendPerSecond: 50, resendCap: 0 })).toMatchObject({ resendPerSecond: 10, resendCap: 1 });
    expect(normalizeSettings({ resendPerSecond: 3 }).resendPerSecond).toBe(3);
    const none = normalizeSettings({ resendPerSecond: 'x' });
    expect(none.resendPerSecond).toBeUndefined();
    expect(none.resendCap).toBeUndefined();
  });

  it('drops fields of the wrong type instead of keeping them', () => {
    const s = normalizeSettings({
      providers: [{ id: 'a', name: 'A', kind: 'openai', baseUrl: 'http://x/v1', model: 'm', numCtx: 'big' }, { id: 'b', kind: 'nope' }, 'junk', { id: 'a', kind: 'ollama' }],
      quickPrompts: 'not a list',
      stepLimit: '25',
      autoAttachPage: 'yes',
      language: 'fr',
      translate: { mode: 'sideways', sites: { 'x.com': { text: true, images: 'no' }, 'y.com': 3 }, glossary: 5 },
      web: 'on',
    });
    expect(s.providers).toEqual([{ id: 'a', name: 'A', kind: 'openai', baseUrl: 'http://x/v1', model: 'm' }]);
    expect(s.quickPrompts).toEqual(DEFAULT_SETTINGS.quickPrompts);
    expect(s.stepLimit).toBeUndefined();
    expect(s.autoAttachPage).toBe(true);
    expect(s.language).toBe('auto');
    expect(s.translate).toEqual({ sites: { 'x.com': { text: true } } });
    expect(s.web).toBeUndefined();
    // What the panel does on every open must not throw.
    expect(() => effectiveQuickPrompts(s)).not.toThrow();
  });

  it('keeps valid settings as they are', () => {
    const good = { ...DEFAULT_SETTINGS, providers: [{ id: 'o', name: 'Ollama', kind: 'ollama' as const, baseUrl: 'http://localhost:11434', model: 'qwen', vision: true, numCtx: 16384 }], activeProviderId: 'o', web: { enabled: false, engine: 'google' as const, blocked: 'a.com' }, splitTasks: false };
    expect(normalizeSettings(good)).toEqual(good);
    expect(normalizeSettings(undefined)).toEqual(DEFAULT_SETTINGS);
  });

  it('keeps the choice to stop asking about pay buttons, and reads anything else as asking', () => {
    expect(normalizeSettings({ providers: [], alwaysAskPay: false }).alwaysAskPay).toBe(false);
    expect(normalizeSettings({ providers: [], alwaysAskPay: 'no' }).alwaysAskPay).toBeUndefined();
    expect(DEFAULT_SETTINGS.alwaysAskPay).toBeUndefined();
  });

  it('reports only the fields a backup gave, so the others keep their current value', () => {
    expect(validSettingsFields({ providers: [], quickPrompts: 7, stepLimit: 40 })).toEqual({ providers: [], stepLimit: 40 });
  });

  it('runs without a step limit unless the user set one; the old 25-step cap is not carried over', () => {
    expect(DEFAULT_SETTINGS.stepLimit).toBeUndefined();
    expect(normalizeSettings({ providers: [], maxSteps: 25 }).stepLimit).toBeUndefined();
    expect(validSettingsFields({ providers: [], stepLimit: 0 })).toEqual({ providers: [] });
  });

  it('keeps only valid http(s) origins in allowedRiskySites on import and migrates legacy hosts on normalizeSettings', () => {
    expect(
      validSettingsFields({
        providers: [],
        allowedRiskySites: ['https://a.com', 'http://localhost:5173', 'a.com', 'com', 'https://a.com/path', 'javascript:alert(1)', '', 3],
      }).allowedRiskySites,
    ).toEqual(['https://a.com', 'http://localhost:5173']);
    expect(validSettingsFields({ providers: [], allowedRiskySites: 'https://a.com' }).allowedRiskySites).toBeUndefined();
    expect(normalizeSettings({ providers: [] }).allowedRiskySites).toBeUndefined();
    expect(normalizeSettings({ providers: [], allowedRiskySites: ['example.com', 'http://localhost:5173', 'com'] }).allowedRiskySites).toEqual([
      'https://example.com',
      'http://localhost:5173',
    ]);
  });
});

describe('sites whose requests are shown unmasked', () => {
  it('refuse an entry that is itself a public suffix, keeping real sites', async () => {
    vi.stubGlobal('chrome', { debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } }, tabs: { onCreated: { addListener: () => {} }, onRemoved: { addListener: () => {} }, onUpdated: { addListener: () => {} } }, runtime: { id: 'ext' }, storage: { local: { get: async () => ({}), set: async () => {} }, session: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: () => {} } } });
    const { rawRequestSites, publicSuffixRawSites } = await import('../../src/lib/settings-store');
    const { isRawSite } = await import('../../src/lib/agent/request-tools');
    const s = { ...DEFAULT_SETTINGS, rawRequestSites: 'co.uk\nhttps://github.io/\n*.seoul.kr\nstaging.shop.test\nlocalhost:3000\nalice.github.io' };
    expect(rawRequestSites(s)).toEqual(['staging.shop.test', 'localhost:3000', 'alice.github.io']);
    expect(publicSuffixRawSites(s)).toEqual(['co.uk', 'https://github.io/', '*.seoul.kr']);
    expect(isRawSite('https://bbc.co.uk/x', rawRequestSites(s))).toBe(false);
    expect(isRawSite('https://bob.github.io/x', rawRequestSites(s))).toBe(false);
    expect(isRawSite('https://alice.github.io/x', rawRequestSites(s))).toBe(true);
  });
});
