import { beforeEach, describe, expect, it, vi } from 'vitest';

const tabs = new Map<number, { id: number; autoDiscardable?: boolean }>();
const updates: Array<[number, { autoDiscardable?: boolean }]> = [];
let failUpdate = false;
vi.stubGlobal('chrome', {
  tabs: {
    get: async (id: number) => {
      const t = tabs.get(id);
      if (!t) throw new Error('no tab');
      return { ...t };
    },
    update: async (id: number, p: { autoDiscardable?: boolean }) => {
      if (failUpdate) throw new Error('refused');
      updates.push([id, p]);
      const t = tabs.get(id);
      if (!t) throw new Error('no tab');
      Object.assign(t, p);
      return { ...t };
    },
  },
});
const { tabGuard } = await import('../../src/lib/browser/tab-guard');

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('tabGuard', () => {
  beforeEach(() => {
    tabGuard.reset();
    tabs.clear();
    updates.length = 0;
    failUpdate = false;
  });

  it('sets autoDiscardable false once for any number of holders and gives it back when the last leaves', async () => {
    tabs.set(1, { id: 1, autoDiscardable: true });
    const a = {};
    const b = {};
    await tabGuard.acquire(1, a);
    await tabGuard.acquire(1, b);
    expect(updates).toEqual([[1, { autoDiscardable: false }]]);
    tabGuard.release(1, a);
    expect(tabGuard.isGuarded(1)).toBe(true);
    expect(tabs.get(1)!.autoDiscardable).toBe(false);
    tabGuard.release(1, b);
    expect(tabs.get(1)!.autoDiscardable).toBe(true);
    expect(tabGuard.isGuarded(1)).toBe(false);
  });

  it('leaves a tab that was already false alone', async () => {
    tabs.set(1, { id: 1, autoDiscardable: false });
    const a = {};
    await tabGuard.acquire(1, a);
    tabGuard.release(1, a);
    expect(updates).toEqual([]);
    expect(tabs.get(1)!.autoDiscardable).toBe(false);
  });

  it('does not let an old owner’s release unguard a tab a newer owner holds (handover)', async () => {
    tabs.set(1, { id: 1, autoDiscardable: true });
    const parent = {};
    const child = {};
    await tabGuard.acquire(1, parent);
    await tabGuard.handover(1, parent, child);
    tabGuard.release(1, parent); // the old run's cleanup, again
    expect(tabGuard.isGuarded(1)).toBe(true);
    expect(tabs.get(1)!.autoDiscardable).toBe(false);
    tabGuard.release(1, child);
    expect(tabs.get(1)!.autoDiscardable).toBe(true);
  });

  it('keeps the guard when a run takes the tab again before an earlier release has settled', async () => {
    tabs.set(1, { id: 1, autoDiscardable: true });
    const a = {};
    const b = {};
    const first = tabGuard.acquire(1, a);
    tabGuard.release(1, a); // left before the guard was even in place
    const second = tabGuard.acquire(1, b);
    await Promise.all([first, second]);
    await flush();
    expect(tabs.get(1)!.autoDiscardable).toBe(false);
    tabGuard.release(1, b);
    await flush();
    expect(tabs.get(1)!.autoDiscardable).toBe(true);
  });

  it('records a failure to set the guard and does not throw', async () => {
    tabs.set(1, { id: 1, autoDiscardable: true });
    failUpdate = true;
    await expect(tabGuard.acquire(1, {})).resolves.toBeUndefined();
    expect(tabGuard.failure(1)).toMatch(/could not be set/);
    expect(tabGuard.isGuarded(1)).toBe(true);
  });

  it('moves the guard to the new id on a replacement and gives back only what it changed', async () => {
    tabs.set(1, { id: 1, autoDiscardable: true });
    tabs.set(9, { id: 9, autoDiscardable: true });
    const a = {};
    await tabGuard.acquire(1, a);
    await tabGuard.move(1, 9, a);
    expect(tabGuard.isGuarded(1)).toBe(false);
    expect(tabGuard.isGuarded(9)).toBe(true);
    expect(tabs.get(9)!.autoDiscardable).toBe(false);
    tabGuard.release(9, a);
    expect(tabs.get(9)!.autoDiscardable).toBe(true);
  });

  it('does not set a tab that was already false back to true after a move', async () => {
    tabs.set(1, { id: 1, autoDiscardable: true });
    tabs.set(9, { id: 9, autoDiscardable: false });
    const a = {};
    await tabGuard.acquire(1, a);
    await tabGuard.move(1, 9, a);
    tabGuard.release(9, a);
    expect(tabs.get(9)!.autoDiscardable).toBe(false);
  });

  it('reads the new tab itself on a move: the old tab being false does not stop it from being given back', async () => {
    tabs.set(1, { id: 1, autoDiscardable: false });
    tabs.set(9, { id: 9, autoDiscardable: true });
    const a = {};
    await tabGuard.acquire(1, a);
    await tabGuard.move(1, 9, a);
    expect(tabs.get(9)!.autoDiscardable).toBe(false);
    tabGuard.release(9, a);
    expect(tabs.get(9)!.autoDiscardable).toBe(true);
  });

  it('records a failed update on the new tab and gives nothing back', async () => {
    tabs.set(1, { id: 1, autoDiscardable: true });
    tabs.set(9, { id: 9, autoDiscardable: true });
    const a = {};
    await tabGuard.acquire(1, a);
    failUpdate = true;
    await tabGuard.move(1, 9, a);
    failUpdate = false;
    expect(tabGuard.failure(9)).toBeDefined();
    updates.length = 0;
    tabGuard.release(9, a);
    await flush();
    expect(updates).toHaveLength(0);
  });
});
