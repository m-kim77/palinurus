import { describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';

vi.stubGlobal('chrome', { storage: { local: { get: async () => ({}), set: async () => {} } } });
const { normalizeSettings, readerChoice } = await import('../../src/lib/settings-store');
const { mergeImportedSettingsWithReview } = await import('../../src/lib/settings-backup');

setLang('en');

const providers = [
  { id: 'chat', name: 'Claude', kind: 'anthropic' as const, baseUrl: 'https://api.anthropic.com', model: 'claude-x' },
  { id: 'local', name: 'LM Studio', kind: 'openai' as const, baseUrl: 'http://localhost:1234/v1', model: 'qwen3-8b' },
];

describe('readerModel setting', () => {
  it('survives storage, and keeps "same" or a connection id', () => {
    expect(normalizeSettings({ providers, readerModel: 'local' }).readerModel).toBe('local');
    expect(normalizeSettings({ providers, readerModel: 'same' }).readerModel).toBe('same');
    expect(normalizeSettings({ providers, readerModel: 7 }).readerModel).toBeUndefined();
  });

  it('reads with the chat’s connection by default', () => {
    const s = normalizeSettings({ providers, activeProviderId: 'chat' });
    expect(readerChoice(s)?.provider?.id).toBe('chat');
    expect(readerChoice(s, { ...providers[0], model: 'served-model' })?.provider?.model).toBe('served-model');
  });

  it('reads with another saved connection when chosen', () => {
    const s = normalizeSettings({ providers, activeProviderId: 'chat', readerModel: 'local' });
    expect(readerChoice(s)?.provider?.id).toBe('local');
  });

  it('names a chosen connection that no longer exists instead of using another one', () => {
    const s = normalizeSettings({ providers, activeProviderId: 'chat', readerModel: 'deleted-id' });
    const r = readerChoice(s);
    expect(r?.provider).toBeUndefined();
    expect(r?.missing).toMatch(/no longer exists/);
  });

  it('is absent without any model connection (ask_page is not offered)', () => {
    expect(readerChoice(normalizeSettings({ providers: [] }))).toBeUndefined();
  });

  it('is imported from a backup only after review, like the chat’s connection: page text would go elsewhere', () => {
    const current = normalizeSettings({ providers, activeProviderId: 'chat' });
    const review = mergeImportedSettingsWithReview(current, { providers, activeProviderId: 'chat', readerModel: 'local' });
    expect(review.merged.readerModel).toBe('local');
    expect(review.safeMerged.readerModel).toBeUndefined();
    expect(review.securityChanges.map((c) => c.kind)).toContain('readerModel');
  });
});
