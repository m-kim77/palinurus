import { describe, expect, it, vi } from 'vitest';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
  tabs: { onCreated: { addListener: () => {} }, onUpdated: { addListener: () => {}, removeListener: () => {} }, onRemoved: { addListener: () => {}, removeListener: () => {} }, onReplaced: { addListener: () => {}, removeListener: () => {} } },
  storage: { local: { get: async () => ({}) }, session: { get: async () => ({}) } },
});
const { identityRefusal, IDENTITY_LOCKED_TEXT } = await import('../../src/lib/agent/saved-info-lock');
const { resendRequestTool } = await import('../../src/lib/agent/resend-tool');
const { compareAccessTool } = await import('../../src/lib/agent/compare-access-tool');
const { networkLog } = await import('../../src/lib/browser/network');

const locked = { savedInfoLocked: () => true };

describe('a locked workspace and saved recon identities', () => {
  it('allows only "anonymous" (any case), and everything when not locked', () => {
    expect(identityRefusal(locked, undefined)).toBeUndefined();
    expect(identityRefusal(locked, 'Anonymous')).toBeUndefined();
    expect(identityRefusal(locked, 'B')).toBe(IDENTITY_LOCKED_TEXT);
    expect(identityRefusal({}, 'B')).toBeUndefined();
  });

  it('resend_request refuses as an identity before anything is sent', async () => {
    networkLog.entries.push({ key: 'r1', tabId: 7, method: 'GET', url: 'https://shop.test/a', requestHeaders: {} } as never);
    const out = await resendRequestTool({ id: 'r1', as: 'B' }, { browser: { tabId: 7 }, ...locked } as never);
    expect(out).toEqual({ text: IDENTITY_LOCKED_TEXT, error: true });
  });

  it('compare_access refuses as an identity', async () => {
    const out = await compareAccessTool({ ids: ['r1'], as: 'B' }, { browser: { tabId: 7 }, ...locked } as never);
    expect(out).toEqual({ text: IDENTITY_LOCKED_TEXT, error: true });
  });
});
