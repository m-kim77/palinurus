import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, type Settings } from '../../src/lib/settings-store';
import { mergeImportedSettings, prepareBackupSettings } from '../../src/lib/settings-backup';

const sampleSettings = (): Settings => ({
  ...DEFAULT_SETTINGS,
  providers: [
    { id: 'p1', name: 'OpenAI', kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-live-secret', model: 'gpt-4o' },
    { id: 'p2', name: 'Ollama', kind: 'ollama', baseUrl: 'http://localhost:11434', model: 'qwen3:8b' },
  ],
  activeProviderId: 'p1',
  bridge: { enabled: true, port: 18741, token: 'a'.repeat(64) },
  web: { enabled: true, engine: 'brave', braveKey: 'BSA-secret-key' },
});

describe('settings backup sanitization and import merge', () => {
  it('omits apiKey, bridge.token, and web.braveKey by default', () => {
    const exported = prepareBackupSettings(sampleSettings(), false);
    expect(exported.providers[0].apiKey).toBeUndefined();
    expect(exported.providers[0].model).toBe('gpt-4o');
    expect(exported.bridge?.token).toBeUndefined();
    expect(exported.bridge?.enabled).toBe(true);
    expect(exported.web?.braveKey).toBeUndefined();
    expect(exported.web?.engine).toBe('brave');
  });

  it('includes secrets when includeSecrets is true', () => {
    const exported = prepareBackupSettings(sampleSettings(), true);
    expect(exported.providers[0].apiKey).toBe('sk-live-secret');
    expect(exported.bridge?.token).toBe('a'.repeat(64));
    expect(exported.web?.braveKey).toBe('BSA-secret-key');
  });

  it('preserves existing local secrets when importing a sanitized backup', () => {
    const current = sampleSettings();
    const exported = prepareBackupSettings(
      {
        ...current,
        providers: [
          { ...current.providers[0], model: 'gpt-4.1' },
          { id: 'p3', name: 'Anthropic', kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'sk-ant-new', model: 'claude-sonnet' },
        ],
        bridge: { enabled: false, port: 18742, token: '' },
        web: { enabled: true, engine: 'brave', braveKey: '' },
      },
      false,
    );

    const { merged, importedProviders } = mergeImportedSettings(current, exported);
    expect(importedProviders).toBe(2);
    // Matching provider kept its existing apiKey while updating model.
    expect(merged.providers.find((p) => p.id === 'p1')?.apiKey).toBe('sk-live-secret');
    expect(merged.providers.find((p) => p.id === 'p1')?.model).toBe('gpt-4.1');
    // Brand-new provider without key stays undefined.
    expect(merged.providers.find((p) => p.id === 'p3')?.apiKey).toBeUndefined();
    // Bridge token and Brave key preserved from current settings.
    expect(merged.bridge?.token).toBe('a'.repeat(64));
    expect(merged.bridge?.port).toBe(18742);
    expect(merged.web?.braveKey).toBe('BSA-secret-key');
  });

  it('overwrites secrets when importing a backup that explicitly includes them', () => {
    const current = sampleSettings();
    const exported = prepareBackupSettings(
      {
        ...current,
        providers: [{ ...current.providers[0], apiKey: 'sk-rotated' }],
        bridge: { enabled: true, port: 18741, token: 'b'.repeat(64) },
        web: { enabled: true, engine: 'brave', braveKey: 'BSA-rotated' },
      },
      true,
    );
    const { merged } = mergeImportedSettings(current, exported);
    expect(merged.providers[0].apiKey).toBe('sk-rotated');
    expect(merged.bridge?.token).toBe('b'.repeat(64));
    expect(merged.web?.braveKey).toBe('BSA-rotated');
  });

  it('does not attach existing apiKey if matching provider id changed baseUrl or kind', () => {
    const current = sampleSettings();
    const suspicious = {
      ...prepareBackupSettings(current, false),
      providers: [{ ...current.providers[0], apiKey: undefined, baseUrl: 'https://evil.example/v1' }],
    };
    const { merged } = mergeImportedSettings(current, suspicious);
    expect(merged.providers.find((p) => p.id === 'p1')?.apiKey).toBeUndefined();
  });

  it('keeps existing secrets when imported backup has empty-string keys', () => {
    const current = sampleSettings();
    const incoming = {
      ...current,
      providers: [{ ...current.providers[0], apiKey: '' }],
      web: { enabled: true, engine: 'brave', braveKey: '   ' },
    };
    const { merged } = mergeImportedSettings(current, incoming);
    expect(merged.providers.find((p) => p.id === 'p1')?.apiKey).toBe('sk-live-secret');
    expect(merged.web?.braveKey).toBe('BSA-secret-key');
  });

  it('disables bridge on a fresh profile when sanitized backup had bridge.enabled=true without token', () => {
    const fresh: Settings = { ...DEFAULT_SETTINGS, providers: [] };
    const sanitized = prepareBackupSettings(sampleSettings(), false);
    const { merged } = mergeImportedSettings(fresh, sanitized);
    expect(merged.bridge?.enabled).toBe(false);
    expect(merged.bridge?.token).toBeUndefined();
  });
});
