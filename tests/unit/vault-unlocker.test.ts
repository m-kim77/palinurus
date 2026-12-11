import { describe, expect, it, vi } from 'vitest';

vi.stubGlobal('chrome', { storage: { local: {}, session: {} } });
const { vaultUnlocker } = await import('../../src/sidepanel/identity-ask');

type Pending = Parameters<Parameters<typeof vaultUnlocker>[1]>[0];

describe('vaultUnlocker', () => {
  it('shows the card for a locked vault and resolves with the answer', async () => {
    const shown: Pending[] = [];
    const unlock = vaultUnlocker(new AbortController().signal, (p) => void shown.push(p), undefined, undefined, async () => true);

    const answer = unlock();
    await vi.waitFor(() => expect(shown[0]).not.toBeNull());
    shown[0]!.answer(true);

    expect(await answer).toBe(true);
    expect(shown.at(-1)).toBeNull();
  });

  it('shows nothing when there is no locked vault', async () => {
    const setPending = vi.fn();
    expect(await vaultUnlocker(new AbortController().signal, setPending, undefined, undefined, async () => false)()).toBe(false);
    expect(setPending).not.toHaveBeenCalled();
  });

  it('shows nothing when the run is stopped while the vault is being read', async () => {
    const ctrl = new AbortController();
    const setPending = vi.fn();
    const answer = vaultUnlocker(ctrl.signal, setPending, undefined, undefined, async () => {
      ctrl.abort();
      return true;
    })();

    expect(await answer).toBe(false);
    expect(setPending).not.toHaveBeenCalled();
  });

  it('closes the card when the run is stopped', async () => {
    const ctrl = new AbortController();
    const shown: Pending[] = [];
    const answer = vaultUnlocker(ctrl.signal, (p) => void shown.push(p), undefined, undefined, async () => true)();
    await vi.waitFor(() => expect(shown).toHaveLength(1));

    ctrl.abort();

    expect(await answer).toBe(false);
    expect(shown.at(-1)).toBeNull();
  });
});
