import { describe, expect, it, vi } from 'vitest';
import { LaneStore } from '../../src/lib/lane';
import { PickLog } from '../../src/sidepanel/pick-log';
import type { TargetTab } from '../../src/sidepanel/hooks';
import type { PanelLanes } from '../../src/sidepanel/lanes';

// Opening a tab waits; the test decides when it is done.
let finishCreate: ((id: number) => void) | undefined;
vi.stubGlobal('chrome', {
  runtime: { id: 'ext' },
  tabs: {
    create: () => new Promise<{ id: number }>((r) => (finishCreate = (id) => r({ id }))),
    remove: async () => undefined,
  },
});
const { laneRunTabs } = await import('../../src/sidepanel/bridge-lane');

/** The panel's target as useTargetTab keeps it: one live scope, read and changed in place. */
function liveTarget(ids: number[], viewing?: number) {
  let scope = [...ids];
  const picks = new PickLog();
  const target = {
    viewing: viewing === undefined ? null : ({ id: viewing, url: 'https://shop.test/' } as chrome.tabs.Tab),
    scopeBy: 'user' as const,
    get scopeIds() {
      return [...scope];
    },
    setScope: (next: number[]) => void (scope = [...next]),
    currentIds: () => [...scope],
    dropFromScope: (drop: readonly number[]) => void (scope = scope.filter((t) => !drop.includes(t))),
    pickTab: (id: number) => {
      picks.record(id);
      scope = [...scope, id];
    },
    takePicks: () => picks.take(scope),
  } as unknown as TargetTab;
  return target;
}

function panelLanes(store: LaneStore): PanelLanes {
  return { store, changed: () => undefined } as unknown as PanelLanes;
}

const mcp = (store: LaneStore, session: string) => store.open({ kind: 'mcp', session, client: 'Codex' }).id;

describe('a lane’s call reads the panel’s target when it decides, not when the call came in', () => {
  it('a pick the user makes while the new tab opens stays the chat’s; only the lane’s tabs leave the chat', async () => {
    const store = new LaneStore();
    const [a, b] = [mcp(store, 's1'), mcp(store, 's2')];
    store.claim(a, 1);
    const target = liveTarget([1]);
    const running = laneRunTabs(panelLanes(store), b, () => target);
    // While Chrome opens b's tab, the user picks tab 7 for the chat.
    target.pickTab(7);
    finishCreate!(50);
    expect(await running).toMatchObject({ ids: [50], opened: 50 });
    expect(target.currentIds()).toEqual([7]);
  });

  it('a tab the user unpicked before the call decides is not taken', async () => {
    const store = new LaneStore();
    const a = mcp(store, 's1');
    store.claim(a, 1);
    const target = liveTarget([1]);
    target.pickTab(2);
    // The user changes their mind before the call (still waiting for its proof) gets to decide.
    target.dropFromScope([2]);
    const run = await laneRunTabs(panelLanes(store), a, () => target);
    expect(run).toEqual({ ids: [1] });
    expect(store.ownerOf(2)).toBeUndefined();
  });

  it('the only session takes the tab the user picked, and the chat lets go of it; a tab the chat opened stays the chat’s', async () => {
    const store = new LaneStore();
    const a = mcp(store, 's1');
    store.claim(a, 1);
    const target = liveTarget([5]);
    target.pickTab(2);
    const run = await laneRunTabs(panelLanes(store), a, () => target);
    expect(run).toEqual({ ids: [1, 2], current: 2 });
    expect(target.currentIds()).toEqual([5]);
    // The pick was used: the next call does not take it again or move back to it.
    expect(await laneRunTabs(panelLanes(store), a, () => target)).toEqual({ ids: [1, 2] });
  });
});

describe('PickLog', () => {
  it('gives the picks since the last take that are still picked, latest last, once', () => {
    const log = new PickLog();
    log.record(1);
    log.record(2);
    log.record(1);
    expect(log.take([1, 2, 3])).toEqual([2, 1]);
    expect(log.take([1, 2, 3])).toEqual([]);
    log.record(4);
    expect(log.take([1])).toEqual([]);
  });
});
