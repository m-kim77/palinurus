import { describe, expect, it, vi } from 'vitest';
import { LaneDelegateTabs, LaneStore } from '../../src/lib/lane';
import type { LaneGrant, LentTab } from '../../src/lib/lane';
import type { DelegateLease } from '../../src/lib/delegate';

function setup(opts: { openTab?: () => Promise<number> } = {}) {
  const store = new LaneStore();
  const parent = store.open({ kind: 'mcp', session: 'sess', client: 'Claude Code' });
  store.claim(parent.id, 10);
  store.claim(parent.id, 11);
  let nextTab = 100;
  const openTab = vi.fn(opts.openTab ?? (async () => nextTab++));
  const grants: LaneGrant[] = [];
  const lent: LentTab[] = [];
  const makeLease = (grant: LaneGrant): DelegateLease => {
    grants.push(grant);
    return {} as DelegateLease;
  };
  const tabs = new LaneDelegateTabs({
    store,
    clientName: () => 'gemma (위임)',
    openTab,
    makeLease,
    onLent: (l) => lent.push(l),
  });
  return { store, parent, tabs, openTab, grants, lent };
}

describe('LaneDelegateTabs: lending a parent’s tab', () => {
  it('moves the named tab to a new delegated lane that knows its parent', async () => {
    const { store, parent, tabs, grants, openTab } = setup();

    await tabs.lease('d1', { session: 'sess', tab: 'T1' });

    const lane = store.laneOfRun('d1')!;
    expect(lane.owner).toEqual({ kind: 'delegate', run: 'd1', parent: parent.id });
    expect(lane.name).toBe('gemma (위임) ①');
    expect(store.ownerOf(10)).toBe(lane.id);
    expect(store.tabsOf(parent.id)).toEqual([11]);
    expect(grants).toEqual([{ lane: lane.id, current: 10, tabs: [10] }]);
    expect(openTab).not.toHaveBeenCalled();
  });

  it('tells the caller which parent tab was lent', async () => {
    const { parent, tabs, lent } = setup();

    await tabs.lease('d1', { session: 'sess', tab: 'T2' });

    expect(lent).toEqual([{ parent: parent.id, tab: 11 }]);
  });

  it('does not make the parent wait for a tab when it lends its last one', async () => {
    const { store, parent, tabs } = setup();
    store.tabClosed(11);

    await tabs.lease('d1', { session: 'sess', tab: 'T1' });

    expect(store.tabsOf(parent.id)).toEqual([]);
    expect(store.get(parent.id)?.awaitingTab).toBe(false);
  });

  it('refuses an alias the parent does not have, and leaves no lane behind', async () => {
    const { store, parent, tabs } = setup();

    await expect(tabs.lease('d1', { session: 'sess', tab: 'T9' })).rejects.toThrow(/no tab T9/);

    // Only the parent, as it is now (it has had its tabs since setup).
    expect(store.list()).toEqual([store.get(parent.id)]);
  });

  it('refuses a session that has no live lane', async () => {
    const { tabs } = setup();

    await expect(tabs.lease('d1', { session: 'unknown' })).rejects.toThrow(/no live lane/);
  });

  it('lends only the parent’s own tabs: an alias that exists only in another lane is refused', async () => {
    const { store, parent, tabs } = setup();
    const other = store.open({ kind: 'mcp', session: 'other', client: 'Codex' });
    store.claim(other.id, 50);
    store.claim(other.id, 51);
    store.claim(other.id, 52);
    expect(store.aliasOf(other.id, 52)).toBe('T3');
    expect(store.aliasOf(parent.id, 52)).toBeUndefined();

    await expect(tabs.lease('d1', { session: 'sess', tab: 'T3' })).rejects.toThrow(/no tab T3/);

    expect(store.ownerOf(52)).toBe(other.id);
    expect(store.list().map((l) => l.id)).toEqual([parent.id, other.id]);
  });

  it('returns the tab to the parent at release and ends the run’s lane', async () => {
    const { store, parent, tabs } = setup();
    await tabs.lease('d1', { session: 'sess', tab: 'T1' });
    const lane = store.laneOfRun('d1')!;

    await tabs.release('d1');

    expect(store.ownerOf(10)).toBe(parent.id);
    expect(store.aliasOf(parent.id, 10)).toBe('T1');
    expect(store.get(lane.id)?.done).toBe(true);
  });
});

describe('LaneDelegateTabs: when the tab is not given back', () => {
  it('leaves the tab alone when the parent ended', async () => {
    const { store, parent, tabs } = setup();
    await tabs.lease('d1', { session: 'sess', tab: 'T1' });
    store.end(parent.id);

    await tabs.release('d1');

    expect(store.ownerOf(10)).toBeUndefined();
    expect(store.tabsOf(parent.id)).toEqual([]);
  });

  it('leaves the tab alone when the user moved it to another lane', async () => {
    const { store, parent, tabs } = setup();
    await tabs.lease('d1', { session: 'sess', tab: 'T1' });
    const mine = store.open({ kind: 'mcp', session: 'other', client: 'Codex' });
    store.move(10, mine.id);

    await tabs.release('d1');

    expect(store.ownerOf(10)).toBe(mine.id);
    expect(store.tabsOf(parent.id)).toEqual([11]);
  });

  it('leaves the tab alone when it left the run and came back later, since its ownership changed', async () => {
    const { store, tabs } = setup();
    await tabs.lease('d1', { session: 'sess', tab: 'T1' });
    const lane = store.laneOfRun('d1')!;
    const other = store.open({ kind: 'mcp', session: 'other', client: 'Codex' });
    store.move(10, other.id);
    store.move(10, lane.id);

    await tabs.release('d1');

    expect(store.ownerOf(10)).toBeUndefined();
  });

  it('does not bring back a closed tab', async () => {
    const { store, parent, tabs } = setup();
    await tabs.lease('d1', { session: 'sess', tab: 'T1' });
    store.tabClosed(10);

    await tabs.release('d1');

    expect(store.ownerOf(10)).toBeUndefined();
    expect(store.tabsOf(parent.id)).toEqual([11]);
  });

  it('returns the replacement when the run’s lent tab was replaced and nothing else changed', async () => {
    const { store, parent, tabs } = setup();
    await tabs.lease('d1', { session: 'sess', tab: 'T1' });
    store.tabReplaced(10, 90);

    await tabs.release('d1');

    expect(store.ownerOf(90)).toBe(parent.id);
    expect(store.aliasOf(parent.id, 90)).toBe('T1');
    expect(store.ownerOf(10)).toBeUndefined();
  });

  it('follows the tab through two replacements', async () => {
    const { store, parent, tabs } = setup();
    await tabs.lease('d1', { session: 'sess', tab: 'T1' });
    store.tabReplaced(10, 90);
    store.tabReplaced(90, 91);

    await tabs.release('d1');

    expect(store.ownerOf(91)).toBe(parent.id);
  });

  it('leaves a replacement alone when the user moved it away after the replacement', async () => {
    const { store, parent, tabs } = setup();
    await tabs.lease('d1', { session: 'sess', tab: 'T1' });
    store.tabReplaced(10, 90);
    const other = store.open({ kind: 'mcp', session: 'other', client: 'Codex' });
    store.move(90, other.id);

    await tabs.release('d1');

    expect(store.ownerOf(90)).toBe(other.id);
    expect(store.tabsOf(parent.id)).toEqual([11]);
  });

  it('does not follow the replacement of a tab the run merely opened', async () => {
    const { store, parent, tabs } = setup();
    await tabs.lease('d1', { session: 'sess', tab: 'T1' });
    const lane = store.laneOfRun('d1')!;
    store.claim(lane.id, 60);
    store.tabReplaced(60, 61);

    await tabs.release('d1');

    expect(store.ownerOf(10)).toBe(parent.id);
    expect(store.ownerOf(61)).toBeUndefined();
  });

  it('stops following replacements after dispose', async () => {
    const { store, parent, tabs } = setup();
    await tabs.lease('d1', { session: 'sess', tab: 'T1' });
    tabs.dispose();
    store.tabReplaced(10, 90);

    await tabs.release('d1');

    expect(store.ownerOf(90)).toBeUndefined();
    expect(store.tabsOf(parent.id)).toEqual([11]);
  });
});

describe('LaneDelegateTabs: a parent left without a tab', () => {
  async function lentLast() {
    const ctx = setup();
    ctx.store.tabClosed(11);
    await ctx.tabs.lease('d1', { session: 'sess', tab: 'T1' });
    return ctx;
  }

  it('waits for a tab when the lent last tab was closed meanwhile', async () => {
    const { store, parent, tabs } = await lentLast();
    store.tabClosed(10);

    await tabs.release('d1');

    expect(store.get(parent.id)?.awaitingTab).toBe(true);
  });

  it('waits for a tab when the user moved the lent last tab to another lane', async () => {
    const { store, parent, tabs } = await lentLast();
    const other = store.open({ kind: 'mcp', session: 'other', client: 'Codex' });
    store.move(10, other.id);

    await tabs.release('d1');

    expect(store.get(parent.id)?.awaitingTab).toBe(true);
  });

  it('waits for a tab when the lent last tab changed owner and came back', async () => {
    const { store, parent, tabs } = await lentLast();
    const lane = store.laneOfRun('d1')!;
    const other = store.open({ kind: 'mcp', session: 'other', client: 'Codex' });
    store.move(10, other.id);
    store.move(10, lane.id);

    await tabs.release('d1');

    expect(store.get(parent.id)?.awaitingTab).toBe(true);
  });

  it('does not wait when the tab was given back', async () => {
    const { store, parent, tabs } = await lentLast();

    await tabs.release('d1');

    expect(store.ownerOf(10)).toBe(parent.id);
    expect(store.get(parent.id)?.awaitingTab).toBe(false);
  });

  it('does not wait when the parent got another tab meanwhile', async () => {
    const { store, parent, tabs } = await lentLast();
    store.tabClosed(10);
    store.claim(parent.id, 12);

    await tabs.release('d1');

    expect(store.get(parent.id)?.awaitingTab).toBe(false);
  });

  it('does not touch a parent that has ended', async () => {
    const { store, parent, tabs } = await lentLast();
    store.tabClosed(10);
    store.end(parent.id);

    await tabs.release('d1');

    expect(store.get(parent.id)).toMatchObject({ done: true, awaitingTab: false });
  });

  it('does not make a parent wait when the run only opened a tab of its own', async () => {
    const { store, parent, tabs } = setup();
    await tabs.lease('d1', { session: 'sess' });

    await tabs.release('d1');

    expect(store.get(parent.id)?.awaitingTab).toBe(false);
  });
});

describe('LaneDelegateTabs: onLent fails', () => {
  function failing() {
    const store = new LaneStore();
    const parent = store.open({ kind: 'mcp', session: 'sess', client: 'Claude Code' });
    store.claim(parent.id, 10);
    store.claim(parent.id, 11);
    const ended = vi.fn();
    const lease = { tabs: { end: ended } } as unknown as DelegateLease;
    const tabs = new LaneDelegateTabs({
      store,
      clientName: () => 'gemma (위임)',
      openTab: async () => 100,
      makeLease: () => lease,
      onLent: () => {
        throw new Error('cancel failed');
      },
    });
    return { store, parent, tabs, ended };
  }

  it('rethrows, gives the tab back to the parent and ends the run’s lane', async () => {
    const { store, parent, tabs } = failing();

    await expect(tabs.lease('d1', { session: 'sess', tab: 'T1' })).rejects.toThrow('cancel failed');

    expect(store.ownerOf(10)).toBe(parent.id);
    expect(store.list().map((l) => l.id)).toEqual([parent.id]);
  });

  it('tears down the lease it had built', async () => {
    const { tabs, ended } = failing();

    await expect(tabs.lease('d1', { session: 'sess', tab: 'T1' })).rejects.toThrow();

    expect(ended).toHaveBeenCalledTimes(1);
  });

  it('keeps no entry, so release does nothing and the run id can be leased again', async () => {
    const { store, parent, tabs } = failing();
    await expect(tabs.lease('d1', { session: 'sess', tab: 'T1' })).rejects.toThrow();

    await tabs.release('d1');

    expect(store.ownerOf(10)).toBe(parent.id);
    await expect(tabs.lease('d1', { session: 'sess', tab: 'T2' })).rejects.toThrow('cancel failed');
  });
});

describe('LaneDelegateTabs: a new tab', () => {
  it('opens a tab through the opener when none is named and gives it to the run', async () => {
    const { store, parent, tabs, openTab, grants } = setup();

    await tabs.lease('d1', { session: 'sess' });

    const lane = store.laneOfRun('d1')!;
    expect(openTab).toHaveBeenCalledTimes(1);
    expect(store.tabsOf(lane.id)).toEqual([100]);
    expect(store.tabsOf(parent.id)).toEqual([10, 11]);
    expect(grants).toEqual([{ lane: lane.id, current: 100, tabs: [100] }]);
  });

  it('opens a tab even when the parent has no tab left', async () => {
    const { store, parent, tabs, openTab } = setup();
    store.tabClosed(10);
    store.tabClosed(11);

    await tabs.lease('d1', { session: 'sess' });

    expect(openTab).toHaveBeenCalledTimes(1);
    expect(store.tabsOf(store.laneOfRun('d1')!.id)).toEqual([100]);
    expect(store.tabsOf(parent.id)).toEqual([]);
  });

  it('leaves the opened tab open and unowned at release', async () => {
    const { store, parent, tabs } = setup();
    await tabs.lease('d1', { session: 'sess' });

    await tabs.release('d1');

    expect(store.ownerOf(100)).toBeUndefined();
    expect(store.tabsOf(parent.id)).toEqual([10, 11]);
  });

  it('ends the run’s lane when the tab cannot be opened', async () => {
    const { store, tabs } = setup({ openTab: async () => Promise.reject(new Error('no window')) });

    await expect(tabs.lease('d1', { session: 'sess' })).rejects.toThrow('no window');

    expect(store.list({ live: false })).toEqual([]);
    expect(store.list({ live: true })).toHaveLength(1);
  });

  it('gives two runs of one session a lane each, numbered apart', async () => {
    const { store, tabs } = setup();

    await tabs.lease('d1', { session: 'sess' });
    await tabs.lease('d2', { session: 'sess' });

    expect(store.laneOfRun('d1')?.name).toBe('gemma (위임) ①');
    expect(store.laneOfRun('d2')?.name).toBe('gemma (위임) ②');
  });
});

describe('LaneDelegateTabs: a lease under way', () => {
  /** An opener that stays pending until `finish` is called. */
  function slowOpener() {
    let finish: (tab: number) => void = () => {};
    const discarded: number[] = [];
    const openTab = () => new Promise<number>((resolve) => (finish = resolve));
    return { openTab, finish: (tab: number) => finish(tab), discarded };
  }

  function slowSetup() {
    const slow = slowOpener();
    const store = new LaneStore();
    const parent = store.open({ kind: 'mcp', session: 'sess', client: 'Claude Code' });
    store.claim(parent.id, 10);
    const tabs = new LaneDelegateTabs({
      store,
      clientName: () => 'gemma (위임)',
      openTab: slow.openTab,
      makeLease: () => ({}) as DelegateLease,
      discardTab: (tab) => void slow.discarded.push(tab),
    });
    return { store, parent, tabs, slow };
  }

  it('is cancelled by a release during openTab: the new tab is let go, not claimed, and no lane stays', async () => {
    const { store, tabs, slow } = slowSetup();
    const pending = tabs.lease('d1', { session: 'sess' });
    const rejected = expect(pending).rejects.toThrow(/released/);

    await tabs.release('d1');
    slow.finish(77);
    await rejected;

    expect(slow.discarded).toEqual([77]);
    expect(store.ownerOf(77)).toBeUndefined();
    expect(store.list().map((l) => l.kind)).toEqual(['mcp']);
  });

  it('rejects when the parent ends during openTab, without claiming the new tab', async () => {
    const { store, parent, tabs, slow } = slowSetup();
    const pending = tabs.lease('d1', { session: 'sess' });
    const rejected = expect(pending).rejects.toThrow(/ended/);

    store.end(parent.id);
    slow.finish(77);
    await rejected;

    expect(slow.discarded).toEqual([77]);
    expect(store.ownerOf(77)).toBeUndefined();
    expect(store.list({ live: true })).toEqual([]);
    expect(store.laneOfRun('d1')).toBeUndefined();
  });

  it('refuses a second concurrent lease for the same run and lets the first finish', async () => {
    const { store, tabs, slow } = slowSetup();
    const first = tabs.lease('d1', { session: 'sess' });

    const second = tabs.lease('d1', { session: 'sess' });
    await expect(second).rejects.toThrow(/already/);
    slow.finish(77);
    await first;

    expect(store.list().filter((l) => l.kind === 'delegate')).toHaveLength(1);
    expect(store.tabsOf(store.laneOfRun('d1')!.id)).toEqual([77]);
  });

  it('lets the run be leased again once a cancelled lease has settled', async () => {
    const { tabs, slow } = slowSetup();
    const first = tabs.lease('d1', { session: 'sess' });
    const rejected = expect(first).rejects.toThrow();
    await tabs.release('d1');
    slow.finish(77);
    await rejected;

    const again = tabs.lease('d1', { session: 'sess' });
    slow.finish(78);

    await expect(again).resolves.toBeDefined();
  });

  it('leaves the run without an entry when it was cancelled, so a later release does nothing', async () => {
    const { store, parent, tabs, slow } = slowSetup();
    const pending = tabs.lease('d1', { session: 'sess' });
    const rejected = expect(pending).rejects.toThrow();
    await tabs.release('d1');
    slow.finish(77);
    await rejected;

    await tabs.release('d1');

    expect(store.tabsOf(parent.id)).toEqual([10]);
  });
});

describe('LaneDelegateTabs: housekeeping', () => {
  it('ignores a release of a run it never leased, and a second release', async () => {
    const { store, parent, tabs } = setup();

    await tabs.release('nope');
    await tabs.lease('d1', { session: 'sess', tab: 'T1' });
    await tabs.release('d1');
    await tabs.release('d1');

    expect(store.ownerOf(10)).toBe(parent.id);
  });

  it('refuses to lease the same run twice', async () => {
    const { tabs } = setup();
    await tabs.lease('d1', { session: 'sess' });

    await expect(tabs.lease('d1', { session: 'sess' })).rejects.toThrow(/already/);
  });

  it('takes the requester from a custom lookup when one is given', async () => {
    const store = new LaneStore();
    const chat = store.open({ kind: 'chat', conversation: 'history', view: 'v1', client: 'Sonnet' });
    store.claim(chat.id, 5);
    const tabs = new LaneDelegateTabs({
      store,
      clientName: () => 'gemma (위임)',
      openTab: async () => 1,
      makeLease: () => ({}) as DelegateLease,
      parentOf: () => chat.id,
    });

    await tabs.lease('d1', { session: 'panel', tab: 'T1' });

    expect(store.ownerOf(5)).toBe(store.laneOfRun('d1')!.id);
  });
});
