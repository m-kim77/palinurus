import { beforeEach, describe, expect, it, vi } from 'vitest';

const tabs = new Map<number, { id: number; windowId: number; groupId: number; active?: boolean; discarded?: boolean; autoDiscardable?: boolean }>();
const log: string[] = [];
vi.stubGlobal('chrome', {
  tabs: {
    get: async (id: number) => ({ ...tabs.get(id)! }),
    update: async (id: number, p: { autoDiscardable?: boolean }) => {
      log.push(`update ${id} ${JSON.stringify(p)}`);
      Object.assign(tabs.get(id)!, p);
      return { ...tabs.get(id)! };
    },
    discard: async (id: number) => {
      log.push(`discard ${id}`);
      tabs.get(id)!.discarded = true;
      return { ...tabs.get(id)! };
    },
  },
});
const { AgentTabTracker, IDLE_TAB_DISCARD_MS } = await import('../../src/lib/browser/agent-tabs');
const { tabGuard } = await import('../../src/lib/browser/tab-guard');

function tracker(extra: Partial<ConstructorParameters<typeof AgentTabTracker>[0]> = {}) {
  let now = 1_000;
  const t = new AgentTabTracker({ getScopeIds: () => [], setScopeIds: () => {}, now: () => now, ...extra });
  return { t, later: () => (now += IDLE_TAB_DISCARD_MS + 1) };
}

describe('idle tab discard keeps tabs a run needs', () => {
  beforeEach(() => {
    tabGuard.reset();
    tabs.clear();
    log.length = 0;
    tabs.set(2, { id: 2, windowId: 1, groupId: 5, active: false, autoDiscardable: true });
  });

  it('skips a tab held by a run (an approval or help wait keeps its guard)', async () => {
    const { t, later } = tracker();
    t.register(2);
    await tabGuard.acquire(2, {});
    later();
    expect(await t.discardIdleNow()).toEqual([]);
    expect(log.some((l) => l.startsWith('discard'))).toBe(false);
    expect(tabs.get(2)!.autoDiscardable).toBe(false);
  });

  it('checks again right before chrome.tabs.discard and puts the guard back when a run took the tab meanwhile', async () => {
    let inUse = false;
    const { t, later } = tracker({
      isInUse: () => inUse,
      // The run takes the tab while the tracker is detaching the debugger.
      onBeforeDiscard: async () => {
        inUse = true;
      },
    });
    t.register(2);
    later();
    expect(await t.discardIdleNow()).toEqual([]);
    expect(log.some((l) => l.startsWith('discard'))).toBe(false);
  });

  it('puts autoDiscardable back to false when the run arrives between the re-enable and the discard', async () => {
    let calls = 0;
    const { t, later } = tracker({ isInUse: () => ++calls >= 3 });
    t.register(2);
    later();
    await t.discardIdleNow();
    expect(log).toContain('update 2 {"autoDiscardable":true}');
    expect(log.at(-1)).toBe('update 2 {"autoDiscardable":false}');
    expect(log.some((l) => l.startsWith('discard'))).toBe(false);
  });

  it('still discards an idle tab nobody holds', async () => {
    const { t, later } = tracker();
    t.register(2);
    later();
    expect(await t.discardIdleNow()).toEqual([2]);
  });
});
