import { describe, expect, it, vi } from 'vitest';
import { LaneScopeSync } from '../../src/lib/bridge/lane-tabs';
import { LaneStore, type TabTakenEvent } from '../../src/lib/lane';
import { otherOwner, ownTabs, watchChatRun } from '../../src/sidepanel/chat-lane-tabs';

/** The chat's lane, holding these tabs, and an MCP session's lane. */
function lanes(tabs: number[]) {
  const store = new LaneStore();
  const chat = store.ensureChat('conv', 'v1', 'gemma').id;
  for (const t of tabs) store.claim(chat, t);
  const mcp = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' }).id;
  return { store, chat, mcp };
}

function chatScope(ids: number[], current: number) {
  const scope = {
    ids: [...ids],
    current,
    all: () => [...scope.ids],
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
    const { store, chat, mcp } = lanes([1, 2]);
    const scope = chatScope([1, 2], 1);
    const stop = vi.fn();
    const watch = watchChatRun(store, chat, stop);
    watch.attach(scope, new LaneScopeSync(store, chat, [1, 2]));
    store.claim(mcp, 9);
    expect(scope.ids).toEqual([1, 2]);
    store.move(2, mcp);
    expect(scope.ids).toEqual([1]);
    expect(stop).not.toHaveBeenCalled();
    store.move(1, mcp);
    expect(scope.ids).toEqual([]);
    expect(stop).toHaveBeenCalledWith('T1', 'Claude Code ①');
    watch.dispose();
  });

  it('a tab the user takes out of the chat’s group leaves the run; the one it works in stops it, naming no lane', () => {
    const { store, chat } = lanes([1, 2]);
    const scope = chatScope([1, 2], 1);
    const stop = vi.fn();
    const watch = watchChatRun(store, chat, stop);
    watch.attach(scope, new LaneScopeSync(store, chat, [1, 2]));
    store.release(chat, 2);
    expect(scope.ids).toEqual([1]);
    expect(stop).not.toHaveBeenCalled();
    store.release(chat, 1);
    expect(stop).toHaveBeenCalledWith('T1', undefined);
    watch.dispose();
  });

  it('a closed tab is left to the run’s scope, as before lanes', () => {
    const { store, chat } = lanes([1, 2]);
    const scope = chatScope([1, 2], 1);
    const stop = vi.fn();
    const watch = watchChatRun(store, chat, stop);
    watch.attach(scope, new LaneScopeSync(store, chat, [1, 2]));
    store.tabClosed(1);
    expect(scope.ids).toEqual([1, 2]);
    expect(stop).not.toHaveBeenCalled();
    watch.dispose();
  });

  it('a tab the run opened that another lane took first is refused and leaves the run', () => {
    const { store, chat, mcp } = lanes([1]);
    const scope = chatScope([1], 1);
    const sync = new LaneScopeSync(store, chat, [1]);
    store.claim(mcp, 7);
    scope.ids.push(7, 8);
    expect(sync.apply(scope)).toBe(true);
    expect(scope.ids).toEqual([1, 8]);
    expect(store.tabsOf(chat)).toEqual([1, 8]);
    expect(store.ownerOf(7)).toBe(mcp);
  });

  it('after the run, nothing more is done', () => {
    const { store, chat, mcp } = lanes([1]);
    const scope = chatScope([1], 1);
    const stop = vi.fn();
    const watch = watchChatRun(store, chat, stop);
    watch.attach(scope, new LaneScopeSync(store, chat, [1]));
    watch.dispose();
    store.move(1, mcp);
    expect(scope.ids).toEqual([1]);
    expect(stop).not.toHaveBeenCalled();
  });
});

describe('a chat run between taking the lock and building its scope', () => {
  it('lets go of a tab a session was given while the run was still getting ready, and stops if it was the start tab', () => {
    const { store, chat, mcp } = lanes([1, 2, 3]);
    const stop = vi.fn();
    const watch = watchChatRun(store, chat, stop);
    // While the model and the vault are read, the user drags tabs 2 and then 1 into the session's group.
    store.move(2, mcp);
    store.move(1, mcp);
    const scope = chatScope([1, 2, 3], 1);
    watch.attach(scope, new LaneScopeSync(store, chat, [1, 2, 3]));
    expect(scope.ids).toEqual([3]);
    expect(stop).toHaveBeenCalledWith('T1', 'Claude Code ①');
    watch.dispose();
  });

  it('starts only in tabs of its own lane, read again right before the scope is built', () => {
    const { store, chat, mcp } = lanes([1, 2, 3]);
    expect(ownTabs(store, chat, [1, 2, 3])).toEqual([1, 2, 3]);
    store.move(2, mcp);
    expect(ownTabs(store, chat, [1, 2, 3])).toEqual([1, 3]);
    expect(otherOwner(store, chat, 2)).toBe('Claude Code ①');
    expect(otherOwner(store, chat, 1)).toBeUndefined();
    expect(otherOwner(store, chat, 99)).toBeUndefined();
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
