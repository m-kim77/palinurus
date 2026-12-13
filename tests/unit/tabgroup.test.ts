import { beforeEach, describe, expect, it, vi } from 'vitest';

// A fake tab strip: tabs with a window and a group, and groups with a title.
type FakeTab = { id: number; windowId: number; groupId: number; pinned?: boolean };
const tabs = new Map<number, FakeTab>();
const groups = new Map<number, { id: number; windowId: number; title?: string; color?: string }>();
let nextGroup = 500;
/** Chrome refuses tab edits while the user drags a tab. */
let dragging = false;
/** Runs once inside the next tabs.group call: the user acting while a sync is under way. */
let midSync: (() => void) | null = null;
const events: [number, { groupId: number }][] = [];
const setGroup = (id: number, groupId: number) => {
  tabs.get(id)!.groupId = groupId;
  events.push([id, { groupId }]);
  for (const [g] of groups) if (![...tabs.values()].some((t) => t.groupId === g)) groups.delete(g);
};
vi.stubGlobal('chrome', {
  tabs: {
    get: async (id: number) => {
      const t = tabs.get(id);
      if (!t) throw new Error('No tab');
      return { ...t };
    },
    query: async (q: { groupId: number }) => [...tabs.values()].filter((t) => t.groupId === q.groupId).map((t) => ({ ...t })),
    group: async (p: { groupId?: number; tabIds: number[]; createProperties?: { windowId: number } }) => {
      if (dragging) throw new Error('Tabs cannot be edited right now (user may be dragging a tab).');
      if (p.tabIds.some((id) => tabs.get(id)?.pinned)) throw new Error('Cannot group pinned tabs');
      let g = p.groupId;
      if (g == null) {
        g = nextGroup++;
        groups.set(g, { id: g, windowId: p.createProperties!.windowId });
      }
      for (const id of p.tabIds) setGroup(id, g);
      const f = midSync;
      midSync = null;
      f?.();
      return g;
    },
    ungroup: async (ids: number | number[]) => {
      for (const id of [ids].flat()) setGroup(id, -1);
    },
  },
  tabGroups: {
    get: async (g: number) => {
      const x = groups.get(g);
      if (!x) throw new Error('No group');
      return x;
    },
    update: async (g: number, p: object) => Object.assign(groups.get(g)!, p),
  },
});
const { ScopeGroup, GROUP_TITLE } = await import('../../src/lib/browser/tabgroup');

beforeEach(() => {
  dragging = false;
  midSync = null;
  tabs.clear();
  groups.clear();
  events.length = 0;
  tabs.set(1, { id: 1, windowId: 10, groupId: -1 });
  tabs.set(2, { id: 2, windowId: 10, groupId: -1 });
  tabs.set(3, { id: 3, windowId: 10, groupId: 77 }); // in a group of the user's own
  tabs.set(4, { id: 4, windowId: 10, groupId: -1, pinned: true });
  tabs.set(5, { id: 5, windowId: 20, groupId: -1 });
  groups.set(77, { id: 77, windowId: 10, title: 'Work' });
});

const make = () => {
  const joined: number[] = [];
  const left: number[] = [];
  const g = new ScopeGroup({ onJoin: (id) => joined.push(id), onLeave: (id) => left.push(id) });
  // Chrome's groupId events, delivered after the call that caused them.
  const deliver = () => {
    for (const [id, info] of events.splice(0)) g.handleUpdated(id, info);
  };
  return { g, joined, left, deliver };
};

describe('ScopeGroup', () => {
  it('groups the chat tabs per window as "🤖 Pilot", leaving pinned tabs and the user\'s own groups alone', async () => {
    const { g, joined, left, deliver } = make();
    await g.sync([1, 2, 3, 4, 5]);
    deliver();
    const g10 = tabs.get(1)!.groupId;
    expect(g10).toBeGreaterThan(0);
    expect(tabs.get(2)!.groupId).toBe(g10);
    expect(groups.get(g10)).toMatchObject({ title: GROUP_TITLE, color: 'purple' });
    expect(tabs.get(3)!.groupId).toBe(77);
    expect(tabs.get(4)!.groupId).toBe(-1);
    const g20 = tabs.get(5)!.groupId;
    expect(g20).toBeGreaterThan(0);
    expect(g20).not.toBe(g10);
    expect(g.list().sort()).toEqual([g10, g20].sort());
    // Our own grouping is not taken for the user dragging tabs around.
    expect(joined).toEqual([]);
    expect(left).toEqual([]);
  });

  it('ungroups tabs that leave the chat without reporting them as dragged out', async () => {
    const { g, left, deliver } = make();
    await g.sync([1, 2]);
    deliver();
    await g.sync([1]);
    deliver();
    expect(tabs.get(2)!.groupId).toBe(-1);
    expect(tabs.get(1)!.groupId).toBeGreaterThan(0);
    expect(left).toEqual([]);
    await g.stop();
    deliver();
    expect(tabs.get(1)!.groupId).toBe(-1);
    expect(g.list()).toEqual([]);
  });

  it('a tab dragged into the group joins; one dragged out leaves', async () => {
    const { g, joined, left, deliver } = make();
    await g.sync([1]);
    deliver();
    const ours = tabs.get(1)!.groupId;
    setGroup(2, ours);
    deliver();
    expect(joined).toEqual([2]);
    await g.sync([1, 2]);
    deliver();
    setGroup(1, -1);
    deliver();
    await vi.waitFor(() => expect(left).toEqual([1]));
  });

  it('a tab moved to another window is grouped there instead of leaving', async () => {
    const { g, left, deliver } = make();
    await g.sync([1, 2]);
    deliver();
    tabs.get(2)!.windowId = 20;
    setGroup(2, -1);
    deliver();
    await vi.waitFor(() => expect(tabs.get(2)!.groupId).toBeGreaterThan(0));
    expect(tabs.get(2)!.groupId).not.toBe(tabs.get(1)!.groupId);
    expect(left).toEqual([]);
  });

  it('a second group of ours that a dragged tab brought into the window is merged into the first', async () => {
    const { g, joined, left, deliver } = make();
    await g.sync([1, 5]);
    deliver();
    const g10 = tabs.get(1)!.groupId;
    const g20 = tabs.get(5)!.groupId;
    // Tab 5 came back to window 10 with its own Pilot group; tab 2 had been dropped into that one.
    groups.get(g20)!.windowId = 10;
    tabs.get(5)!.windowId = 10;
    tabs.get(2)!.groupId = g20;
    g.handleAttached(5);
    await vi.waitFor(() => expect(tabs.get(5)!.groupId).toBe(g10));
    deliver();
    expect(tabs.get(2)!.groupId).toBe(g10);
    expect(groups.has(g20)).toBe(false);
    expect(g.list()).toEqual([g10]);
    expect(joined).toEqual([2]);
    expect(left).toEqual([]);
  });

  it('tries again when Chrome refuses to group while a tab is being dragged', async () => {
    const { g, deliver } = make();
    dragging = true;
    await g.sync([1]);
    expect(tabs.get(1)!.groupId).toBe(-1);
    dragging = false;
    await vi.waitFor(() => expect(tabs.get(1)!.groupId).toBeGreaterThan(0), { timeout: 2000 });
    deliver();
    expect(g.list()).toHaveLength(1);
  });

  it('a tab dragged into the group while a sync is under way joins once', async () => {
    const { g, joined, deliver } = make();
    await g.sync([1]);
    deliver();
    const ours = tabs.get(1)!.groupId;
    // Chrome reports the user's drag (and the sync's own change) before the sync has finished.
    midSync = () => {
      setGroup(2, ours);
      deliver();
    };
    await g.sync([1, 5]);
    deliver();
    await g.sync([1, 5, 2]);
    deliver();
    expect(joined).toEqual([2]);
    expect(tabs.get(2)!.groupId).toBe(ours);
  });

  it('a tab dragged out of the group while a sync is under way leaves and is not put back', async () => {
    const { g, joined, left, deliver } = make();
    await g.sync([1, 2]);
    deliver();
    midSync = () => {
      setGroup(1, -1);
      deliver();
    };
    await g.sync([1, 2, 5]);
    deliver();
    await vi.waitFor(() => expect(left).toEqual([1]));
    await g.sync([2, 5]);
    deliver();
    expect(tabs.get(1)!.groupId).toBe(-1);
    expect(joined).toEqual([]);
  });

  it('shows the label it is given on its groups, now and on groups made later', async () => {
    const { g } = make();
    await g.sync([1]);
    const first = tabs.get(1)!.groupId;
    g.setLabel('Sonnet 5.5 · 클릭 중', 'orange');
    await Promise.resolve();
    expect(groups.get(first)).toMatchObject({ title: 'Sonnet 5.5 · 클릭 중', color: 'orange' });
    await g.sync([1, 5]);
    expect(groups.get(tabs.get(5)!.groupId)).toMatchObject({ title: 'Sonnet 5.5 · 클릭 중', color: 'orange' });
  });

  it('still knows its group by an earlier label after it comes back under a new id', async () => {
    const { g } = make();
    g.setLabel('Claude Code · 읽는 중', 'orange');
    g.setLabel('Claude Code · 클릭 중', 'orange');
    // A group of ours dragged to another window: Chrome gives it a new id, with the old title.
    groups.set(900, { id: 900, windowId: 20, title: 'Claude Code · 읽는 중', color: 'orange' });
    tabs.get(5)!.groupId = 900;
    await g.sync([5]);
    expect(g.isOurs(900)).toBe(true);
    expect(GROUP_TITLE).toBe('🤖 Pilot');
  });
});
