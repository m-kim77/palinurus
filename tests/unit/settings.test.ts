import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, effectiveQuickPrompts, normalizeSettings, validSettingsFields } from '../../src/lib/settings-store';

describe('normalizeSettings', () => {
  it('drops fields of the wrong type instead of keeping them', () => {
    const s = normalizeSettings({
      providers: [{ id: 'a', name: 'A', kind: 'openai', baseUrl: 'http://x/v1', model: 'm', numCtx: 'big' }, { id: 'b', kind: 'nope' }, 'junk', { id: 'a', kind: 'ollama' }],
      quickPrompts: 'not a list',
      maxSteps: '25',
      autoAttachPage: 'yes',
      language: 'fr',
      translate: { mode: 'sideways', sites: { 'x.com': { text: true, images: 'no' }, 'y.com': 3 }, glossary: 5 },
      web: 'on',
    });
    expect(s.providers).toEqual([{ id: 'a', name: 'A', kind: 'openai', baseUrl: 'http://x/v1', model: 'm' }]);
    expect(s.quickPrompts).toEqual(DEFAULT_SETTINGS.quickPrompts);
    expect(s.maxSteps).toBe(DEFAULT_SETTINGS.maxSteps);
    expect(s.autoAttachPage).toBe(true);
    expect(s.language).toBe('auto');
    expect(s.translate).toEqual({ sites: { 'x.com': { text: true } } });
    expect(s.web).toBeUndefined();
    // What the panel does on every open must not throw.
    expect(() => effectiveQuickPrompts(s)).not.toThrow();
  });

  it('keeps valid settings as they are', () => {
    const good = { ...DEFAULT_SETTINGS, providers: [{ id: 'o', name: 'Ollama', kind: 'ollama' as const, baseUrl: 'http://localhost:11434', model: 'qwen', vision: true, numCtx: 16384 }], activeProviderId: 'o', web: { enabled: false, engine: 'bing' as const, blocked: 'a.com' }, splitTasks: false };
    expect(normalizeSettings(good)).toEqual(good);
    expect(normalizeSettings(undefined)).toEqual(DEFAULT_SETTINGS);
  });

  it('reports only the fields a backup gave, so the others keep their current value', () => {
    expect(validSettingsFields({ providers: [], quickPrompts: 7, maxSteps: 40 })).toEqual({ providers: [], maxSteps: 40 });
  });
});
