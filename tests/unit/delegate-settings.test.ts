import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, delegateChoice, normalizeSettings, type Settings } from '../../src/lib/settings-store';
import { delegateModels } from '../../src/lib/delegate/models';
import type { ProviderConfig } from '../../src/lib/providers/types';

const provider = (id: string, over: Partial<ProviderConfig> = {}): ProviderConfig => ({ id, name: 'LM Studio', kind: 'openai', baseUrl: 'http://localhost:1234/v1', model: 'gemma', ...over });

describe('delegateModels setting', () => {
  it('defaults to no connection chosen', () => {
    const s = normalizeSettings(undefined);

    expect(s.delegateModels).toEqual([]);
    expect(DEFAULT_SETTINGS.delegateModels).toEqual([]);
  });

  it('keeps string ids once each, trimmed, and drops other values', () => {
    const raw = { providers: [], delegateModels: [' a ', 'b', 'a', 3, null, '', 'b'] };

    const s = normalizeSettings(raw);

    expect(s.delegateModels).toEqual(['a', 'b']);
  });

  it('falls back to the default when the value is not a list', () => {
    const s = normalizeSettings({ providers: [], delegateModels: 'a' });

    expect(s.delegateModels).toEqual([]);
  });
});

describe('delegateChoice', () => {
  const settings = (over: Partial<Settings>): Settings => ({ ...DEFAULT_SETTINGS, providers: [provider('a'), provider('b')], ...over });

  it('gives the chosen connections that still exist, in the saved order', () => {
    const choice = delegateChoice(settings({ delegateModels: ['b', 'a'] }));

    expect(choice.providers.map((p) => p.id)).toEqual(['a', 'b']);
    expect(choice.missing).toBeUndefined();
  });

  it('leaves out a removed connection and asks to choose again', () => {
    const choice = delegateChoice(settings({ delegateModels: ['a', 'gone'] }));

    expect(choice.providers.map((p) => p.id)).toEqual(['a']);
    expect(choice.missing).toMatch(/choose again/);
  });

  it('gives nothing when nothing is chosen', () => {
    expect(delegateChoice(settings({ delegateModels: undefined })).providers).toEqual([]);
  });
});

describe('delegate model labels', () => {
  it('shows only the display name and numbers a repeated one', () => {
    const s: Settings = { ...DEFAULT_SETTINGS, providers: [provider('a', { apiKey: 'sk-1' }), provider('b'), provider('c', { name: 'Ollama', model: 'qwen3' })], delegateModels: ['a', 'b', 'c'] };

    const labels = delegateModels(s).map((m) => m.label);

    expect(labels).toEqual(['LM Studio · gemma', 'LM Studio · gemma (2)', 'Ollama · qwen3']);
  });
});

describe('diagnoseStuck setting', () => {
  it('is on unless it was turned off', () => {
    expect(normalizeSettings(undefined).diagnoseStuck).toBeUndefined();
    expect(normalizeSettings({ providers: [], diagnoseStuck: false }).diagnoseStuck).toBe(false);
    expect(normalizeSettings({ providers: [], diagnoseStuck: true }).diagnoseStuck).toBe(true);
    expect(normalizeSettings({ providers: [], diagnoseStuck: 'no' }).diagnoseStuck).toBeUndefined();
  });
});
