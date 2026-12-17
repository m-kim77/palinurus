import { describe, expect, it, vi } from 'vitest';
import { LaneStore, type TabTakenEvent } from '../../src/lib/lane';
import { letGoOfTakenTabs, type ChatLanes } from '../../src/sidepanel/chat-lane-tabs';

/** The lanes as the panel gives them to the chat. */
function chatLanes(store: LaneStore): ChatLanes {
  return {
    nameOf: (tab) => {
      const owner = store.ownerOf(tab);
      return owner ? store.get(owner)?.name : undefined;
    },
    onTabTaken: (f) => store.onTabTaken((e) => f(e.tab, store.get(e.lane)?.name ?? e.lane)),
  };
}

function chatScope(ids: number[], current: number) {
  const scope = {
    ids: [...ids],
    current,
    has: (t: number) => scope.ids.includes(t),
    alias: (t: number) => `T${ids.indexOf(t) + 1}`,
    remove: (t: number) => {
      scope.ids = scope.ids.filter((x) => x !== t);
    },
  };
  return scope;
}

describe('a running chat and the lanes', () => {
  it('lets go of a tab the user drags into a session’s group, and stops when it was working there', () => {
    const store = new LaneStore();
    const lane = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' }).id;
    const scope = chatScope([1, 2], 1);
    const stop = vi.fn();
    const off = letGoOfTakenTabs(chatLanes(store), scope, stop);
    store.claim(lane, 9);
    expect(scope.ids).toEqual([1, 2]);
    store.move(2, lane);
    expect(scope.ids).toEqual([1]);
    expect(stop).not.toHaveBeenCalled();
    store.move(1, lane);
    expect(scope.ids).toEqual([]);
    expect(stop).toHaveBeenCalledWith('T1', 'Claude Code ①');
    off();
  });

  it('after the run, nothing more is done', () => {
    const store = new LaneStore();
    const lane = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' }).id;
    const scope = chatScope([1], 1);
    const stop = vi.fn();
    letGoOfTakenTabs(chatLanes(store), scope, stop)();
    store.claim(lane, 1);
    expect(scope.ids).toEqual([1]);
    expect(stop).not.toHaveBeenCalled();
  });
});

describe('the lane store reports a tab given to a lane', () => {
  it('for a claim and a move, not for a release or a move to the lane that has it', () => {
    const store = new LaneStore();
    const [a, b] = ['s1', 's2'].map((session) => store.open({ kind: 'mcp', session, client: 'Codex' }).id);
    const seen: TabTakenEvent[] = [];
    const off = store.onTabTaken((e) => seen.push(e));
    store.claim(a, 1);
    store.move(1, b);
    store.move(1, b);
    store.release(b, 1);
    expect(seen).toEqual([
      { lane: a, tab: 1 },
      { lane: b, tab: 1 },
    ]);
    off();
  });
});
