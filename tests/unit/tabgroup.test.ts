import { beforeEach, describe, expect, it, vi } from 'vitest';

// A fake tab strip: tabs with a window and a group, and groups with a title.
type FakeTab = { id: number; windowId: number; groupId: number; pinned?: boolean; active?: boolean };
const tabs = new Map<number, FakeTab>();
const groups = new Map<number, { id: number; windowId: number; title?: string; color?: string; collapsed?: boolean }>();
const groupUpdates: Array<[number, Record<string, unknown>]> = [];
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
    update: async (g: number, p: Record<string, unknown>) => {
      groupUpdates.push([g, { ...p }]);
      return Object.assign(groups.get(g)!, p);
    },
  },
});
const { ScopeGroup, GROUP_TITLE } = await import('../../src/lib/browser/tabgroup');

beforeEach(() => {
  dragging = false;
  midSync = null;
  tabs.clear();
  groups.clear();
  groupUpdates.length = 0;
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

  it('recovers the same tabs under a new group ID even with an older label', async () => {
    const { g, deliver } = make();
    tabs.get(5)!.windowId = 10;
    await g.sync([5]);
    deliver();
    const oldGroup = tabs.get(5)!.groupId;
    g.setLabel('Claude Code · 읽는 중', 'orange');
    g.setLabel('Claude Code · 클릭 중', 'orange');
    // A group of ours dragged to another window: Chrome gives it a new id, with the old title.
    groups.delete(oldGroup);
    tabs.get(5)!.windowId = 20;
    groups.set(900, { id: 900, windowId: 20, title: 'Claude Code · 읽는 중', color: 'orange' });
    tabs.get(5)!.groupId = 900;
    await g.sync([5]);
    expect(g.isOurs(900)).toBe(true);
    expect(GROUP_TITLE).toBe('🤖 Pilot');
  });

  it('recovers an entire renamed group when removal arrives before attachment', async () => {
    const { g, joined, left, deliver } = make();
    await g.sync([1, 2]);
    deliver();
    const old = tabs.get(1)!.groupId;
    groups.delete(old);
    g.handleGroupRemoved(old);
    groups.set(902, { id: 902, windowId: 20, title: 'Custom name' });
    for (const id of [1, 2]) Object.assign(tabs.get(id)!, { windowId: 20, groupId: 902 });
    g.handleAttached(2);
    await g.sync([1, 2]);
    expect(g.list()).toEqual([902]);
    expect(joined).toEqual([]);
    expect(left).toEqual([]);
  });

  it('does not claim a new group holding only some of the former members', async () => {
    const { g, deliver } = make();
    await g.sync([1, 2]);
    deliver();
    groups.set(903, { id: 903, windowId: 20, title: GROUP_TITLE });
    Object.assign(tabs.get(1)!, { windowId: 20, groupId: 903 });
    await g.sync([1, 2]);
    expect(g.isOurs(903)).toBe(false);
    await g.stop();
    expect(tabs.get(1)!.groupId).toBe(903);
  });

  it('rechecks an attachment that arrives during a sync', async () => {
    const { g, deliver } = make();
    await g.sync([1]);
    deliver();
    midSync = () => {
      Object.assign(tabs.get(1)!, { windowId: 20, groupId: -1 });
      g.handleAttached(1);
    };
    await g.sync([1, 5]);
    await vi.waitFor(() => expect(tabs.get(1)!.groupId).toBe(tabs.get(5)!.groupId));
  });

  it('recovers a moved cross-window group even when Chrome reports the new groupId via onUpdated first', async () => {
    const { g, left, deliver } = make();
    tabs.get(5)!.windowId = 10;
    await g.sync([5]);
    deliver();
    const oldGroup = tabs.get(5)!.groupId;
    g.setLabel('mock-model', 'cyan');
    // Group moved to window 20 under a new id and onUpdated fired before regroup ran.
    groups.delete(oldGroup);
    tabs.get(5)!.windowId = 20;
    groups.set(901, { id: 901, windowId: 20, title: 'mock-model', color: 'cyan' });
    setGroup(5, 901);
    deliver();
    await vi.waitFor(() => expect(g.isOurs(901)).toBe(true));
    expect(left).toEqual([]);
  });

  it('leaves a user group with the same title as the model untouched and does not pull sibling tabs into scope', async () => {
    const { g, joined, deliver } = make();
    g.setLabel('mock-model', 'cyan');
    await g.sync([1]);
    deliver();
    const ours = tabs.get(1)!.groupId;

    // User's own group named "mock-model" in the same window (holding tab 3 and sibling tab 6) and in window 20 (tab 5 and sibling tab 7).
    tabs.set(6, { id: 6, windowId: 10, groupId: 77 });
    groups.set(77, { id: 77, windowId: 10, title: 'mock-model', color: 'cyan' });
    tabs.set(7, { id: 7, windowId: 20, groupId: 88 });
    tabs.get(5)!.groupId = 88;
    groups.set(88, { id: 88, windowId: 20, title: 'mock-model', color: 'cyan' });

    await g.sync([1, 3, 5]);
    deliver();

    expect(g.isOurs(77)).toBe(false);
    expect(g.isOurs(88)).toBe(false);
    expect(tabs.get(1)!.groupId).toBe(ours);
    expect(tabs.get(3)!.groupId).toBe(77);
    expect(tabs.get(6)!.groupId).toBe(77);
    expect(tabs.get(5)!.groupId).toBe(88);
    expect(tabs.get(7)!.groupId).toBe(88);
    expect(joined).toEqual([]);
  });

  it('does not adopt an existing user group with the same title when a placed AI tab moves into it across windows', async () => {
    const { g, joined, left, deliver } = make();
    g.setLabel('mock-model', 'cyan');
    await g.sync([1]);
    deliver();
    expect(tabs.get(1)!.windowId).toBe(10);

    // Existing user group 88 in window 20 named "mock-model", holding user tabs 5 and 7.
    tabs.set(7, { id: 7, windowId: 20, groupId: 88 });
    tabs.get(5)!.groupId = 88;
    groups.set(88, { id: 88, windowId: 20, title: 'mock-model', color: 'cyan' });

    // Move already-placed AI tab 1 from window 10 directly into user group 88 in window 20 (via Chrome events only).
    let changes = 0;
    g.onChange(() => changes++);
    tabs.get(1)!.windowId = 20;
    setGroup(1, -1);
    deliver();
    setGroup(1, 88);
    deliver();
    g.handleAttached(1);
    await vi.waitFor(() => expect(changes).toBeGreaterThanOrEqual(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(g.isOurs(88)).toBe(false);
    expect(joined).toEqual([]);

    await g.sync([1]);
    deliver();

    expect(g.isOurs(88)).toBe(false);
    expect(tabs.get(1)!.groupId).toBe(88);
    expect(tabs.get(5)!.groupId).toBe(88);
    expect(tabs.get(7)!.groupId).toBe(88);
    expect(joined).toEqual([]);
    expect(left).toEqual([]);
  });

  it('calls chrome.tabGroups.update only when label or color transitions (no blinking)', async () => {
    const { g, deliver } = make();
    g.setLabel('🤖 Pilot ●', 'purple');
    await g.sync([1]);
    deliver();
    const gid = tabs.get(1)!.groupId;
    expect(groups.get(gid)).toMatchObject({ title: '🤖 Pilot ●', color: 'purple' });
    groupUpdates.length = 0;

    // Repeated calls with the same static state must NOT call chrome.tabGroups.update.
    g.setLabel('🤖 Pilot ●', 'purple');
    g.setLabel('🤖 Pilot ●', 'purple');
    await Promise.resolve();
    expect(groupUpdates).toEqual([]);

    // Transition to waiting updates title and color once.
    g.setLabel('🤖 Pilot !', 'yellow');
    await Promise.resolve();
    expect(groupUpdates).toEqual([[gid, { title: '🤖 Pilot !', color: 'yellow' }]]);

    // Repeated waiting calls do nothing.
    g.setLabel('🤖 Pilot !', 'yellow');
    await Promise.resolve();
    expect(groupUpdates).toHaveLength(1);

    // Transition to done updates once.
    g.setLabel('🤖 Pilot ✓', 'green');
    await Promise.resolve();
    expect(groupUpdates).toEqual([
      [gid, { title: '🤖 Pilot !', color: 'yellow' }],
      [gid, { title: '🤖 Pilot ✓', color: 'green' }],
    ]);
  });

  it('collapses the group in background mode when no tab in the group is active', async () => {
    tabs.get(1)!.active = false;
    tabs.get(2)!.active = true;
    const { g, deliver } = make();
    g.setCollapsed(true);
    await g.sync([1]);
    deliver();
    const gid = tabs.get(1)!.groupId;
    expect(groups.get(gid)?.collapsed).toBe(true);
    expect(g.isCollapseDeferred()).toBe(false);

    // Switching back to view mode expands the group.
    await g.setCollapsed(false);
    expect(groups.get(gid)?.collapsed).toBe(false);
    expect(g.isCollapseDeferred()).toBe(false);
  });

  it('defers collapsing while the user is viewing a tab inside the group and collapses once they switch away', async () => {
    tabs.get(1)!.active = true;
    tabs.get(2)!.active = false;
    const { g, deliver } = make();
    g.setCollapsed(true);
    await g.sync([1]);
    deliver();
    const gid = tabs.get(1)!.groupId;
    expect(groups.get(gid)?.collapsed).not.toBe(true);
    expect(g.isCollapseDeferred()).toBe(true);

    // User switches to tab 2 (outside the group).
    tabs.get(1)!.active = false;
    tabs.get(2)!.active = true;
    await g.handleActivated(2, 10);
    expect(groups.get(gid)?.collapsed).toBe(true);
    expect(g.isCollapseDeferred()).toBe(false);

    // Activating another outside tab does NOT issue redundant update calls when already collapsed.
    groupUpdates.length = 0;
    await g.handleActivated(2, 10);
    expect(groupUpdates).toEqual([]);
  });
});
