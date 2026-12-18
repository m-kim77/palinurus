import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { commitNewTab, LaneScopeSync, laneStart, NOTE_NEW_TAB, NOTE_NOTHING_PICKED, NOTE_TABS_GONE, NOTE_VIEWED_TAKEN, scopeEdit, soleMcpLane, syncLaneTabs } from '../../src/lib/bridge/lane-tabs';
import { LaneStore } from '../../src/lib/lane';

// A few fake tabs: the tab scope and the tab tools only reach for chrome.tabs.
const open = new Map<number, { id: number; title: string; url: string; windowId: number; index: number }>();
vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, sendCommand: async () => ({}) },
  tabs: {
    onCreated: { addListener: () => {} },
    onActivated: { addListener: () => {} },
    onUpdated: { addListener: () => {}, removeListener: () => {} },
    onRemoved: { addListener: () => {}, removeListener: () => {} },
    onReplaced: { addListener: () => {}, removeListener: () => {} },
    query: async () => [],
    get: async (id: number) => {
      const t = open.get(id);
      if (!t) throw new Error(`No tab with id: ${id}`);
      return { status: 'complete', ...t };
    },
    update: async (id: number) => open.get(id),
  },
  scripting: { executeScript: vi.fn(async () => [{ result: undefined }]) },
});
const { TabScope } = await import('../../src/lib/browser/tabscope');
const { executeTool } = await import('../../src/lib/agent/tools');

setLang('en');

beforeEach(() => {
  open.clear();
  open.set(1, { id: 1, title: 'Shop', url: 'chrome://newtab/', windowId: 1, index: 0 });
  open.set(2, { id: 2, title: 'Mail', url: 'chrome://version/', windowId: 1, index: 1 });
  open.set(3, { id: 3, title: 'Bank', url: 'chrome://settings/', windowId: 1, index: 2 });
});

describe('an unproven lane', () => {
  it('is never the only MCP lane, nor does it stop a proven one from being so', () => {
    const store = new LaneStore();
    const proven = mcpLane(store, 'S1');
    const unproven = mcpLane(store, 'S2');
    store.markUnproven(unproven);
    expect(soleMcpLane(store, unproven)).toBe(false);
    expect(soleMcpLane(store, proven)).toBe(true);
  });
});

const mcpLane = (store: LaneStore, session: string, client = 'Claude Code') => store.open({ kind: 'mcp', session, client }).id;

/** A call's scope as the panel builds it: the lane's tabs, numbered by the lane store, changes going back to the lane. */
function scopeOf(store: LaneStore, lane: string) {
  const ids = store.tabsOf(lane);
  return new TabScope(ids, ids[0], new Map(store.aliasNumbers(lane)), { onChange: (next) => syncLaneTabs(store, lane, next) });
}

describe('first tabs', () => {
  it('one session starts in the picked tab, and the other picked tabs come along, as today', () => {
    const store = new LaneStore();
    const lane = mcpLane(store, 's1');
    expect(laneStart(store, lane, { picked: [1, 3], viewed: 2 })).toEqual({ kind: 'tabs', tabs: [1, 3], adopted: [1, 3], current: 1 });
    expect(store.aliasOf(lane, 1)).toBe('T1');
    expect(store.aliasOf(lane, 3)).toBe('T2');
  });

  it('a second session finding the picked tab taken starts in the viewed tab when no lane has it (§3.1 rule 2)', () => {
    const store = new LaneStore();
    const pick = { picked: [1], viewed: 2 };
    const a = mcpLane(store, 's1');
    const b = mcpLane(store, 's2', 'Codex');
    expect(laneStart(store, a, pick)).toEqual({ kind: 'tabs', tabs: [1], adopted: [1], current: 1 });
    expect(laneStart(store, b, pick)).toEqual({ kind: 'tabs', tabs: [2], adopted: [2], current: 2 });
    expect([store.ownerOf(1), store.ownerOf(2)]).toEqual([a, b]);
  });

  it('a session opens a new tab only when both the picked and the viewed tab are taken (§3.1 rule 3)', () => {
    const store = new LaneStore();
    const pick = { picked: [1], viewed: 2 };
    const [a, b, c] = [mcpLane(store, 's1'), mcpLane(store, 's2', 'Codex'), mcpLane(store, 's3', 'Codex')];
    laneStart(store, a, pick);
    laneStart(store, b, pick);
    expect(laneStart(store, c, pick)).toEqual({ kind: 'new-tab', note: NOTE_NEW_TAB });
  });

  it('with nothing picked, a session starts in the viewed tab, and the next one, finding it taken, in a new tab', () => {
    const store = new LaneStore();
    const pick = { picked: [], viewed: 2 };
    const a = mcpLane(store, 's1');
    const b = mcpLane(store, 's2', 'Codex');
    expect(laneStart(store, a, pick)).toEqual({ kind: 'tabs', tabs: [2], adopted: [2], current: 2 });
    // The note names the viewed tab: the user picked none.
    expect(laneStart(store, b, pick)).toEqual({ kind: 'new-tab', note: NOTE_VIEWED_TAKEN });
    expect(store.ownerOf(2)).toBe(a);
  });

  it('a new tab is not marked assigned until it exists: a call refused before it (the tab limit) leaves the next pick free', () => {
    const store = new LaneStore();
    const [a, b] = [mcpLane(store, 's1'), mcpLane(store, 's2', 'Codex')];
    laneStart(store, a, { picked: [1], viewed: 1 });
    // b would need a new tab; the panel refuses it (the limit) without opening one.
    expect(laneStart(store, b, { picked: [1], viewed: 1 })).toEqual({ kind: 'new-tab', note: NOTE_NEW_TAB });
    expect(store.get(b)?.firstTabAssigned).toBe(false);
    // The user then picks a free tab: the next call starts there.
    expect(laneStart(store, b, { picked: [3], viewed: 1 })).toEqual({ kind: 'tabs', tabs: [3], adopted: [3], current: 3 });
  });

  it('a new tab, once open, is the lane’s; if a picked tab came free meanwhile, that one is taken instead', () => {
    const store = new LaneStore();
    const [a, b] = [mcpLane(store, 's1'), mcpLane(store, 's2', 'Codex')];
    laneStart(store, a, { picked: [1] });
    expect(commitNewTab(store, b, 50, { picked: [1] })).toEqual({ kind: 'claimed' });
    expect(store.tabsOf(b)).toEqual([50]);
    const c = mcpLane(store, 's3', 'Codex');
    store.release(a, 1);
    expect(commitNewTab(store, c, 51, { picked: [1] })).toEqual({ kind: 'took-other', tabs: [1] });
    expect(store.ownerOf(51)).toBeUndefined();
  });

  it('the only session follows the user’s new pick, as before lanes: the tab is taken and the call starts there', () => {
    const store = new LaneStore();
    const a = mcpLane(store, 's1');
    laneStart(store, a, { picked: [1] });
    expect(laneStart(store, a, { picked: [2], viewed: 3, fresh: [2] })).toEqual({ kind: 'tabs', tabs: [1, 2], adopted: [2], current: 2 });
    // Nothing new picked: nothing changes, and the call goes on where the last one ended.
    expect(laneStart(store, a, { picked: [], viewed: 3 })).toEqual({ kind: 'tabs', tabs: [1, 2], adopted: [] });
  });

  it('follows only the user’s picks: tabs the chat opened or a restored conversation brought are not taken', () => {
    const store = new LaneStore();
    const a = mcpLane(store, 's1');
    laneStart(store, a, { picked: [1] });
    // The chat's scope holds 5 (opened by the chat) and 6 (restored), and the user picked 7.
    expect(laneStart(store, a, { picked: [5, 6, 7], fresh: [7] })).toEqual({ kind: 'tabs', tabs: [1, 7], adopted: [7], current: 7 });
    expect([store.ownerOf(5), store.ownerOf(6)]).toEqual([undefined, undefined]);
  });

  it('a re-pick of a tab the session already has moves its call there, as before lanes', () => {
    const store = new LaneStore();
    const a = mcpLane(store, 's1');
    laneStart(store, a, { picked: [1, 2] });
    expect(laneStart(store, a, { picked: [2], fresh: [2] })).toEqual({ kind: 'tabs', tabs: [1, 2], adopted: [], current: 2 });
    // Two picks since the last call: the latest is where it starts.
    expect(laneStart(store, a, { picked: [3, 1], fresh: [3, 1] })).toEqual({ kind: 'tabs', tabs: [1, 2, 3], adopted: [3], current: 1 });
  });

  it('a pick of a tab another lane has is not taken, and does not move the call', () => {
    const store = new LaneStore();
    // The chat holds tab 4 and is running: no session takes it.
    const chat = store.open({ kind: 'chat', conversation: 'c', view: 'v', client: 'Sonnet' }).id;
    store.claim(chat, 4);
    store.setActivity(chat, 'running');
    const a = mcpLane(store, 's1');
    laneStart(store, a, { picked: [1] });
    expect(laneStart(store, a, { picked: [4], fresh: [4] })).toEqual({ kind: 'tabs', tabs: [1], adopted: [] });
    expect(store.ownerOf(4)).toBe(chat);
  });

  it('the only session takes the user’s new pick from the idle chat that holds it: the tab moves between the lanes (§3.1)', () => {
    const store = new LaneStore();
    const chat = store.ensureChat('c', 'v1', 'Sonnet').id;
    const a = mcpLane(store, 's1');
    laneStart(store, a, { picked: [1] });
    // The user picks tab 4 in the panel: it is the chat's until the session follows the pick.
    store.claim(chat, 4);
    expect(laneStart(store, a, { picked: [4], fresh: [4] })).toEqual({ kind: 'tabs', tabs: [1, 4], adopted: [4], current: 4 });
    expect(store.ownerOf(4)).toBe(a);
    expect(store.tabsOf(chat)).toEqual([]);
  });

  it('with a second session alive, the chat keeps its tab: the handover is the first session’s only', () => {
    const store = new LaneStore();
    const chat = store.ensureChat('c', 'v1', 'Sonnet').id;
    const [a, b] = [mcpLane(store, 's1'), mcpLane(store, 's2', 'Codex')];
    laneStart(store, a, { picked: [1] });
    laneStart(store, b, { picked: [], viewed: 2 });
    store.claim(chat, 4);
    expect(laneStart(store, a, { picked: [4], fresh: [4] })).toEqual({ kind: 'tabs', tabs: [1], adopted: [] });
    expect(store.ownerOf(4)).toBe(chat);
  });

  it('with two sessions, a later pick is not taken by either (moving tabs between sessions is §6.3’s)', () => {
    const store = new LaneStore();
    const [a, b] = [mcpLane(store, 's1'), mcpLane(store, 's2', 'Codex')];
    laneStart(store, a, { picked: [1] });
    laneStart(store, b, { picked: [], viewed: 2 });
    expect(laneStart(store, a, { picked: [3], viewed: 3 })).toEqual({ kind: 'tabs', tabs: [1], adopted: [] });
    expect(store.ownerOf(3)).toBeUndefined();
  });

  it('a lane whose tabs were all closed continues in a new tab, not in the viewed one, unless the user picks one', () => {
    const store = new LaneStore();
    const a = mcpLane(store, 's1');
    laneStart(store, a, { picked: [1] });
    store.tabClosed(1);
    expect(laneStart(store, a, { picked: [], viewed: 2 })).toEqual({ kind: 'new-tab', note: NOTE_TABS_GONE });
    expect(store.ownerOf(2)).toBeUndefined();
    expect(laneStart(store, a, { picked: [3], viewed: 2, fresh: [3] })).toEqual({ kind: 'tabs', tabs: [3], adopted: [3], current: 3 });
  });

  it('after the first session took the pick (the chat let go of it), the next one with nothing viewed starts in a new tab', () => {
    const store = new LaneStore();
    const [a, b] = [mcpLane(store, 's1'), mcpLane(store, 's2', 'Codex')];
    laneStart(store, a, { picked: [1] });
    expect(laneStart(store, b, { picked: [] })).toEqual({ kind: 'new-tab', note: NOTE_NOTHING_PICKED });
    expect(NOTE_NOTHING_PICKED).toBe('No tab was picked or viewed, so this session started in a new tab.');
    expect(store.ownerOf(1)).toBe(a);
  });

  it('a first call that starts in a fresh pick marks the lane assigned: once that tab is closed, it opens a new tab, not the viewed one', () => {
    const store = new LaneStore();
    const a = mcpLane(store, 's1');
    expect(laneStart(store, a, { picked: [1], viewed: 7, fresh: [1] })).toEqual({ kind: 'tabs', tabs: [1], adopted: [1], current: 1 });
    expect(store.get(a)?.firstTabAssigned).toBe(true);
    store.tabClosed(1);
    expect(laneStart(store, a, { picked: [], viewed: 7 })).toEqual({ kind: 'new-tab', note: NOTE_TABS_GONE });
    expect(store.ownerOf(7)).toBeUndefined();
  });

  it('a lane given a tab another way (the user dragged one into its group) also opens a new tab once its tabs are gone', () => {
    const store = new LaneStore();
    const a = mcpLane(store, 's1');
    store.move(4, a);
    expect(store.get(a)?.firstTabAssigned).toBe(true);
    store.tabClosed(4);
    expect(laneStart(store, a, { picked: [], viewed: 7 })).toEqual({ kind: 'new-tab', note: NOTE_TABS_GONE });
  });

  it('with no picked and no viewed tab there is nothing to start in', () => {
    const store = new LaneStore();
    expect(laneStart(store, mcpLane(store, 's1'), { picked: [] })).toEqual({ kind: 'no-tab' });
  });
});

describe('a lane’s tabs in a call', () => {
  it('T1 resolves only inside the lane: each session has its own T1, and another lane’s tab is never one of its tabs', async () => {
    const store = new LaneStore();
    const a = mcpLane(store, 's1');
    const b = mcpLane(store, 's2', 'Codex');
    laneStart(store, a, { picked: [1], viewed: 2 });
    laneStart(store, b, { picked: [], viewed: 2 });
    expect(store.resolve(a, 'T1')).toBe(1);
    expect(store.resolve(b, 'T1')).toBe(2);
    expect(store.resolve(b, 'T2')).toBeUndefined();

    const scopeB = scopeOf(store, b);
    const ctx = { browser: scopeB.browser(), tabs: scopeB, folders: [], vision: false };
    const list = await executeTool('list_tabs', {}, ctx);
    expect(list.text).toContain('T1 "Mail"');
    expect(list.text).not.toContain('Shop');
    const denied = await executeTool('switch_tab', { tab: 'T2' }, ctx);
    expect(denied.error).toBe(true);
    expect(scopeB.resolve('T1')).toBe(2);
    expect(scopeB.has(1)).toBe(false);
  });

  it('tabs the call gains join the lane, tabs it loses leave it, and numbers are never reused', () => {
    const store = new LaneStore();
    const a = mcpLane(store, 's1');
    laneStart(store, a, { picked: [1] });
    const first = scopeOf(store, a);
    first.add(2);
    expect(store.tabsOf(a)).toEqual([1, 2]);
    expect(first.alias(2)).toBe('T2');
    first.remove(2);
    expect(store.ownerOf(2)).toBeUndefined();
    // The next call sees the same numbers as the store hands out: T3, not T2 again.
    const next = scopeOf(store, a);
    next.add(3);
    expect(next.alias(3)).toBe('T3');
    expect(store.aliasOf(a, 3)).toBe('T3');
  });

  it('a call cannot take another lane’s tab into its lane', () => {
    const store = new LaneStore();
    const a = mcpLane(store, 's1');
    const b = mcpLane(store, 's2');
    laneStart(store, a, { picked: [1] });
    laneStart(store, b, { picked: [], viewed: 2 });
    expect(syncLaneTabs(store, b, [2, 1])).toEqual([1]);
    expect(store.ownerOf(1)).toBe(a);
  });

  it('a tab another lane has is taken out of the call\'s scope instead of being kept there', () => {
    const store = new LaneStore();
    const a = mcpLane(store, 's1');
    const b = mcpLane(store, 's2');
    laneStart(store, a, { picked: [1] });
    laneStart(store, b, { picked: [], viewed: 2 });
    const seen: number[][] = [];
    const sync = new LaneScopeSync(store, b, [2]);
    const scope: InstanceType<typeof TabScope> = new TabScope([2], 2, new Map(store.aliasNumbers(b)), {
      onChange: (ids) => {
        seen.push(ids);
        sync.apply(scope);
      },
    });
    scope.add(1);
    expect(scope.has(1)).toBe(false);
    expect(scope.all()).toEqual([2]);
    expect(seen).toEqual([[2, 1], [2]]);
    expect(store.ownerOf(1)).toBe(a);
    expect(store.tabsOf(b)).toEqual([2]);
    scope.add(3);
    expect(store.tabsOf(b)).toEqual([2, 3]);
  });

  it('a tab the lane loses mid-call leaves the call, and no later change of the call claims it back', () => {
    const store = new LaneStore();
    const a = mcpLane(store, 's1');
    laneStart(store, a, { picked: [1, 2] });
    const sync = new LaneScopeSync(store, a, [1, 2]);
    const scope: InstanceType<typeof TabScope> = new TabScope([1, 2], 1, new Map(store.aliasNumbers(a)), { onChange: () => void sync.apply(scope) });
    const off = store.onTabLeft((e) => {
      if (e.lane === a) sync.revoke(e.tab, scope);
    });
    // The user ungroups tab 2.
    store.release(a, 2);
    expect(scope.has(2)).toBe(false);
    // The call goes on changing its scope: tab 2 stays unowned.
    scope.add(3);
    expect(store.ownerOf(2)).toBeUndefined();
    expect(store.tabsOf(a)).toEqual([1, 3]);
    // The call's own close of a tab is no revocation.
    expect(sync.revoke(9, scope)).toBe(false);
    off();
  });

  it('a list edit is a swap when as many tabs come as go', () => {
    expect(scopeEdit([1, 2, 3], [1, 9, 3])).toEqual({ removed: [], replaced: [[2, 9]] });
    expect(scopeEdit([1, 2, 3], [1])).toEqual({ removed: [2, 3], replaced: [] });
    expect(scopeEdit([1], [1])).toEqual({ removed: [], replaced: [] });
  });
});
