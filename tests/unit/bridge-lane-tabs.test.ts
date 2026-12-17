import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { keepScopeToLane, laneStart, NOTE_NEW_TAB, NOTE_TABS_GONE, scopeEdit, syncLaneTabs } from '../../src/lib/bridge/lane-tabs';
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
    expect(laneStart(store, lane, { picked: [1, 3], viewed: 2 })).toEqual({ kind: 'tabs', tabs: [1, 3] });
    expect(store.aliasOf(lane, 1)).toBe('T1');
    expect(store.aliasOf(lane, 3)).toBe('T2');
  });

  it('two sessions get different first tabs: the second does not take the viewed tab when the picked one is taken', () => {
    const store = new LaneStore();
    const pick = { picked: [1], viewed: 2 };
    const a = mcpLane(store, 's1');
    const b = mcpLane(store, 's2', 'Codex');
    expect(laneStart(store, a, pick)).toEqual({ kind: 'tabs', tabs: [1] });
    expect(laneStart(store, b, pick)).toEqual({ kind: 'new-tab', note: NOTE_NEW_TAB });
    expect(store.ownerOf(1)).toBe(a);
    expect(store.ownerOf(2)).toBeUndefined();
  });

  it('with nothing picked, a session starts in the viewed tab, and the next one, finding it taken, in a new tab', () => {
    const store = new LaneStore();
    const pick = { picked: [], viewed: 2 };
    const a = mcpLane(store, 's1');
    const b = mcpLane(store, 's2', 'Codex');
    expect(laneStart(store, a, pick)).toEqual({ kind: 'tabs', tabs: [2] });
    expect(laneStart(store, b, pick)).toEqual({ kind: 'new-tab', note: NOTE_NEW_TAB });
    expect(store.ownerOf(2)).toBe(a);
  });

  it('a later call works in the lane’s own tabs, whatever the user picks or views now', () => {
    const store = new LaneStore();
    const a = mcpLane(store, 's1');
    laneStart(store, a, { picked: [1] });
    expect(laneStart(store, a, { picked: [2], viewed: 3 })).toEqual({ kind: 'tabs', tabs: [1] });
  });

  it('a lane whose tabs were all closed continues in a new tab, not in the viewed one', () => {
    const store = new LaneStore();
    const a = mcpLane(store, 's1');
    laneStart(store, a, { picked: [1] });
    store.tabClosed(1);
    expect(laneStart(store, a, { picked: [], viewed: 2 })).toEqual({ kind: 'new-tab', note: NOTE_TABS_GONE });
    expect(store.ownerOf(2)).toBeUndefined();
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
    const scope: InstanceType<typeof TabScope> = new TabScope([2], 2, new Map(store.aliasNumbers(b)), {
      onChange: (ids) => {
        seen.push(ids);
        keepScopeToLane(store, b, scope);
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

  it('a list edit is a swap when as many tabs come as go', () => {
    expect(scopeEdit([1, 2, 3], [1, 9, 3])).toEqual({ removed: [], replaced: [[2, 9]] });
    expect(scopeEdit([1, 2, 3], [1])).toEqual({ removed: [2, 3], replaced: [] });
    expect(scopeEdit([1], [1])).toEqual({ removed: [], replaced: [] });
  });
});
