import { describe, expect, it, vi } from 'vitest';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, attach: async () => {}, sendCommand: async () => ({}) },
  tabs: { onCreated: { addListener: () => {} } },
});
vi.mock('../../src/lib/vault/store', async (orig) => ({
  ...(await orig<typeof import('../../src/lib/vault/store')>()),
  loadVaultEntries: async () => null,
  getVaultStatus: async () => 'locked',
}));

const { vaultUnlocker } = await import('../../src/sidepanel/identity-ask');
const { UnlockWithdrawn } = await import('../../src/lib/agent/saved-fill');
const { performUntimed } = await import('../../src/lib/agent/action');
const { withdrawAsks } = await import('../../src/sidepanel/withdraw-asks');

const locked = async () => true;

/** Runs the unlocker and answers its card at once. */
function unlockerAnswering(answer: boolean | 'withdrawn') {
  return vaultUnlocker(new AbortController().signal, (p) => p?.answer(answer), undefined, undefined, locked);
}

describe('vaultUnlocker', () => {
  it('throws UnlockWithdrawn for a saved login whose question a change of the task took back', async () => {
    await expect(unlockerAnswering('withdrawn')('login', 'https://example.com')).rejects.toBeInstanceOf(UnlockWithdrawn);
  });

  it('answers false for a withdrawn question about anything else, and for the user closing the card', async () => {
    expect(await unlockerAnswering('withdrawn')('personal')).toBe(false);
    expect(await unlockerAnswering(false)('login', 'https://example.com')).toBe(false);
  });
});

describe('fill_saved after a withdrawn unlock', () => {
  const browser = {
    tabId: 1,
    refOriginInfo: async () => ({ ok: true, origin: 'https://example.com', tag: 'input', inputType: 'password' }),
    tab: async () => ({ id: 1, url: 'https://example.com/' }),
  };

  it('is a declined call, so the run can tell it from a vault the user left locked', async () => {
    const unlockVault = async () => {
      throw new UnlockWithdrawn();
    };
    const res = await performUntimed('fill_saved', { ref: 1 }, { browser: browser as never, vision: false, unlockVault } as never);
    expect(res.status).toBe('declined');
  });

  it('stays a failure when the user left the vault locked', async () => {
    const res = await performUntimed('fill_saved', { ref: 1 }, { browser: browser as never, vision: false, unlockVault: async () => false } as never);
    expect(res.status).toBe('failed');
  });
});

describe('withdrawAsks and the voided flag', () => {
  const none = { pending: null, identityPending: null, unlockPending: null, captchaPending: null, paused: null };

  it('withdraws a vault unlock as "withdrawn" and counts it as voided', () => {
    const answer = vi.fn();
    expect(withdrawAsks({ ...none, unlockPending: { answer } as never })).toBe(true);
    expect(answer).toHaveBeenCalledWith('withdrawn');
  });

  it('skips a CAPTCHA wait without voiding anything: no call was declined', () => {
    const skip = vi.fn();
    expect(withdrawAsks({ ...none, captchaPending: { skip } as never })).toBe(false);
    expect(skip).toHaveBeenCalled();
  });
});
