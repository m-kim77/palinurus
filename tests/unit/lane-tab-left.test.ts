import { describe, expect, it, vi } from 'vitest';
import { LaneScopeSync } from '../../src/lib/bridge/lane-tabs';
import { LaneStore, type TabLeftEvent } from '../../src/lib/lane';
import { linkedAbort, watchLaneTabs } from '../../src/sidepanel/bridge-call-tabs';

const mcp = (store: LaneStore, session: string) => store.open({ kind: 'mcp', session, client: 'Claude Code' }).id;

/** A running call's scope, as small as the watch needs. */
function fakeScope(ids: number[], current: number) {
  const scope = {
    ids: [...ids],
    current,
    all: () => [...scope.ids],
    remove: (id: number) => {
      scope.ids = scope.ids.filter((x) => x !== id);
      if (scope.current === id) scope.current = scope.ids[0] ?? -1;
    },
  };
  return scope;
}

describe('a lane losing a tab', () => {
  it('is reported for a release, a move to another lane, a close and the lane’s end, and not for a claim', () => {
    const store = new LaneStore();
    const [a, b] = [mcp(store, 's1'), mcp(store, 's2')];
    const seen: TabLeftEvent[] = [];
    const off = store.onTabLeft((e) => seen.push(e));
    for (const t of [1, 2, 3, 4]) store.claim(a, t);
    store.release(a, 1);
    store.move(2, b);
    store.tabClosed(3);
    store.end(a);
    store.release(a, 99);
    expect(seen).toEqual([
      { lane: a, tab: 1, reason: 'released' },
      { lane: a, tab: 2, reason: 'moved' },
      { lane: a, tab: 3, reason: 'closed' },
      { lane: a, tab: 4, reason: 'ended' },
    ]);
    off();
  });

  it('stops the running call when the tab it works in leaves, and only takes other tabs out of it', () => {
    const store = new LaneStore();
    const [a, b] = [mcp(store, 's1'), mcp(store, 's2')];
    store.claim(a, 1);
    store.claim(a, 2);
    store.claim(b, 7);
    const scope = fakeScope([1, 2], 1);
    const lost = vi.fn();
    const off = watchLaneTabs({ store, lane: a, scope, sync: new LaneScopeSync(store, a, [1, 2]), onCurrentLost: lost });
    store.release(b, 7);
    expect(scope.ids).toEqual([1, 2]);
    store.release(a, 2);
    expect(scope.ids).toEqual([1]);
    expect(lost).not.toHaveBeenCalled();
    // The user ungroups the tab the call waits for approval in.
    store.release(a, 1);
    expect(lost).toHaveBeenCalledWith(1);
    expect(scope.ids).toEqual([]);
    off();
  });

  it('an abort of the call’s own controller, or of the link’s, stops it', () => {
    const parent = new AbortController();
    const own = linkedAbort(parent.signal);
    own.abort();
    expect(own.signal.aborted).toBe(true);
    expect(parent.signal.aborted).toBe(false);
    const other = linkedAbort(parent.signal);
    parent.abort();
    expect(other.signal.aborted).toBe(true);
    expect(linkedAbort(parent.signal).signal.aborted).toBe(true);
  });
});
