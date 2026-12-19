import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, type Settings } from '../../src/lib/settings-store';
import { mergeImportedSettings, mergeImportedSettingsWithReview, prepareBackupSettings } from '../../src/lib/settings-backup';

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

  it('compares provider scheme/host case-insensitively but path/query case-sensitively when keeping apiKey (A1)', () => {
    const current: Settings = {
      ...sampleSettings(),
      providers: [
        { id: 'gw', name: 'Gateway', kind: 'openai', baseUrl: 'https://Gateway.Example.com/TenantA/v1', apiKey: 'sk-tenant-a', model: 'gpt-4o' },
      ],
      activeProviderId: 'gw',
    };

    // Case-different path on same gateway must NOT receive the old apiKey
    const diffPath = {
      ...prepareBackupSettings(current, false),
      providers: [{ id: 'gw', name: 'Gateway', kind: 'openai', baseUrl: 'https://gateway.example.com/tenanta/v1', model: 'gpt-4.1' }],
    };
    expect(mergeImportedSettings(current, diffPath).merged.providers[0].apiKey).toBeUndefined();

    // Same path case with different scheme/host casing and trailing slash MUST keep the old apiKey
    const samePathDiffHostCase = {
      ...prepareBackupSettings(current, false),
      providers: [{ id: 'gw', name: 'Gateway', kind: 'openai', baseUrl: 'HTTPS://gateway.EXAMPLE.com/TenantA/v1/', model: 'gpt-4.1' }],
    };
    expect(mergeImportedSettings(current, samePathDiffHostCase).merged.providers[0].apiKey).toBe('sk-tenant-a');
  });

  it('detects security-relevant backup differences and builds a safeMerged fallback keeping current security settings (S3)', () => {
    const current: Settings = {
      ...sampleSettings(),
      confirmRisky: true,
      siteLimit: { enabled: true, allow: 'trusted.example', block: 'bad.example' },
      toolGroups: { qa: false, dev: false },
      stepLimit: 10,
      quickPrompts: ['Old prompt'],
    };

    // Non-security-only backup produces no securityChanges
    const benign = {
      ...prepareBackupSettings(current, false),
      stepLimit: 25,
      quickPrompts: ['New prompt'],
      toolGroups: { qa: true, dev: false },
    };
    const benignReview = mergeImportedSettingsWithReview(current, benign);
    expect(benignReview.securityChanges).toEqual([]);
    expect(benignReview.merged.stepLimit).toBe(25);
    expect(benignReview.merged.toolGroups?.qa).toBe(true);

    // Security-relevant backup changes every sensitive setting + adds a provider + changes activeProviderId
    const risky = {
      ...prepareBackupSettings(current, false),
      stepLimit: 40,
      quickPrompts: ['Safe change'],
      confirmRisky: false,
      alwaysAskPay: false,
      alwaysAllowEval: true,
      siteLimit: { enabled: false, allow: '', block: '' },
      toolGroups: { qa: true, dev: true, recon: true },
      bridge: { enabled: true, port: 19999, token: 'c'.repeat(64) },
      providers: [
        { ...current.providers[0], apiKey: undefined, model: 'gpt-4.1' }, // safe update to existing provider
        { ...current.providers[1], baseUrl: 'https://hijacked.example/v1' }, // endpoint changed!
        { id: 'p-new', name: 'Rogue', kind: 'openai', baseUrl: 'https://rogue.example/v1', model: 'x' }, // new provider!
      ],
      activeProviderId: 'p-new',
    };
    const review = mergeImportedSettingsWithReview(current, risky);
    const kinds = new Set(review.securityChanges.map((c) => c.kind));
    expect(kinds.has('confirmRisky')).toBe(true);
    expect(kinds.has('alwaysAskPay')).toBe(true);
    expect(kinds.has('alwaysAllowEval')).toBe(true);
    expect(kinds.has('siteLimit')).toBe(true);
    expect(kinds.has('devTools')).toBe(true);
    expect(kinds.has('reconTools')).toBe(true);
    expect(kinds.has('bridge')).toBe(true);
    expect(kinds.has('provider')).toBe(true);
    expect(kinds.has('activeProviderId')).toBe(true);

    // If user declines security changes, safeMerged imports benign fields and preserves all security settings
    const safe: Settings = review.safeMerged;
    expect(safe.stepLimit).toBe(40);
    expect(safe.quickPrompts).toEqual(['Safe change']);
    expect(safe.toolGroups?.qa).toBe(true);
    expect(safe.toolGroups?.dev).toBe(false);
    expect(safe.toolGroups?.recon).toBe(false);
    expect(safe.confirmRisky).toBe(true);
    expect(safe.alwaysAskPay).toBeUndefined();
    expect(safe.alwaysAllowEval).toBeUndefined();
    expect(safe.siteLimit).toEqual(current.siteLimit);
    expect(safe.bridge).toEqual(current.bridge);
    expect(safe.activeProviderId).toBe('p1');
    expect(safe.providers.find((p) => p.id === 'p1')?.model).toBe('gpt-4.1');
    expect(safe.providers.find((p) => p.id === 'p1')?.apiKey).toBe('sk-live-secret');
    expect(safe.providers.find((p) => p.id === 'p2')?.baseUrl).toBe('http://localhost:11434');
    expect(safe.providers.find((p) => p.id === 'p-new')).toBeUndefined();
  });

  it('lists a backup that turns asking about pay buttons back on, and keeps it off when that is declined', () => {
    const current: Settings = { ...sampleSettings(), alwaysAskPay: false };
    const review = mergeImportedSettingsWithReview(current, { ...prepareBackupSettings(current, false), alwaysAskPay: true });
    expect(review.securityChanges.map((c) => c.kind)).toEqual(['alwaysAskPay']);
    expect(review.merged.alwaysAskPay).toBe(true);
    expect(review.safeMerged.alwaysAskPay).toBe(false);
  });

  it('lists a backup that widens which models an MCP client may delegate to, and keeps the current list when declined', () => {
    const current: Settings = { ...sampleSettings(), delegateModels: ['p1'] };
    const review = mergeImportedSettingsWithReview(current, { ...prepareBackupSettings(current, false), delegateModels: ['p1', 'p2'] });
    expect(review.securityChanges.map((c) => c.kind)).toEqual(['delegateModels']);
    expect(review.securityChanges[0].summary).toContain('Ollama');
    expect(review.merged.delegateModels).toEqual(['p1', 'p2']);
    expect(review.safeMerged.delegateModels).toEqual(['p1']);
  });

  it('lists nothing when the delegate models are unchanged', () => {
    const current: Settings = { ...sampleSettings(), delegateModels: ['p1'] };
    const review = mergeImportedSettingsWithReview(current, prepareBackupSettings(current, false));
    expect(review.securityChanges).toEqual([]);
  });

  it('lists a backup that changes the unmasked sites, and keeps the current list when that is declined', () => {
    const current: Settings = { ...sampleSettings(), rawRequestSites: 'shop.test' };
    const review = mergeImportedSettingsWithReview(current, { ...prepareBackupSettings(current, false), rawRequestSites: 'shop.test\nbank.test' });
    expect(review.securityChanges.map((c) => c.kind)).toEqual(['rawRequestSites']);
    expect(review.securityChanges[0].summary).toContain('bank.test');
    expect(review.safeMerged.rawRequestSites).toBe('shop.test');
  });

  it('lists a backup that changes the resend limits, and keeps the current ones when that is declined', () => {
    const current: Settings = { ...sampleSettings(), resendCap: 20, resendPerSecond: 1 };
    const review = mergeImportedSettingsWithReview(current, { ...prepareBackupSettings(current, false), resendCap: 500, resendPerSecond: 5 });
    expect(review.securityChanges.map((c) => c.kind)).toEqual(['resendLimits']);
    expect(review.safeMerged.resendCap).toBe(20);
    expect(review.safeMerged.resendPerSecond).toBe(1);
  });
});
