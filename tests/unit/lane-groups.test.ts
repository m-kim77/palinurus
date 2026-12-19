import { beforeEach, describe, expect, it, vi } from 'vitest';

// A fake tab strip: tabs with a window and a group, groups with a title and a colour. Like Chrome it
// reports every groupId change as an event (here at once, after the call that made it) and drops a
// group when its last tab leaves.
type FakeTab = { id: number; windowId: number; groupId: number; pinned?: boolean };
type FakeGroup = { id: number; windowId: number; title?: string; color?: string; collapsed?: boolean };
const tabs = new Map<number, FakeTab>();
const groups = new Map<number, FakeGroup>();
let nextGroup = 500;
let created = 0;
let current: { handleUpdated: (id: number, info: { groupId: number }) => void; handleGroupRemoved: (id: number) => void } | null = null;

const setGroup = (id: number, groupId: number) => {
  tabs.get(id)!.groupId = groupId;
  queueMicrotask(() => current?.handleUpdated(id, { groupId }));
  for (const g of [...groups.keys()]) {
    if ([...tabs.values()].some((t) => t.groupId === g)) continue;
    groups.delete(g);
    queueMicrotask(() => current?.handleGroupRemoved(g));
  }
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
      let g = p.groupId;
      if (g == null) {
        g = nextGroup++;
        created++;
        groups.set(g, { id: g, windowId: p.createProperties!.windowId });
      }
      for (const id of p.tabIds) setGroup(id, g);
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
      return { ...x };
    },
    update: async (g: number, p: Record<string, unknown>) => Object.assign(groups.get(g) ?? {}, p),
  },
});

const { LaneGroups } = await import('../../src/lib/browser/lane-groups');
const { GROUP_TITLE } = await import('../../src/lib/browser/tabgroup');
const { setLang } = await import('../../src/lib/i18n');
type Input = import('../../src/lib/lane').LaneGroupInput;

const lane = (id: string, name: string, color: Input['color'], tabIds: number[], more: Partial<Input> = {}): Input => ({
  id,
  name,
  color,
  title: name,
  tabIds,
  waiting: false,
  done: false,
  ...more,
});

const A = (tabIds: number[], more: Partial<Input> = {}) => lane('lane-1', 'Claude Code ①', 'blue', tabIds, more);
const B = (tabIds: number[], more: Partial<Input> = {}) => lane('lane-2', 'Claude Code ②', 'green', tabIds, more);

const make = () => {
  const joined: [string | undefined, number][] = [];
  const left: [string | undefined, number][] = [];
  const gone: string[] = [];
  const g = new LaneGroups({
    onJoin: (l, id) => joined.push([l, id]),
    onLeave: (l, id) => left.push([l, id]),
    onDoneGone: (l) => gone.push(l),
  });
  current = g;
  return { g, joined, left, gone };
};

const groupOf = (id: number) => tabs.get(id)!.groupId;
const info = (id: number) => groups.get(groupOf(id));
const settle = () => new Promise<void>((r) => setTimeout(r, 0));

beforeEach(() => {
  setLang('ko');
  tabs.clear();
  groups.clear();
  created = 0;
  current = null;
  for (const [id, windowId] of [[1, 10], [2, 10], [3, 10], [4, 10], [5, 20], [6, 20]]) tabs.set(id, { id, windowId, groupId: -1 });
});

describe('LaneGroups', () => {
  it('gives two lanes two groups with their own names and colours, and the chat its own', async () => {
    const { g } = make();
    g.setChatLabel('mock-model', 'cyan');
    await g.sync([A([1]), B([2, 3])], [4]);
    expect(groupOf(1)).toBeGreaterThan(0);
    expect(groupOf(2)).toBe(groupOf(3));
    expect(groupOf(2)).not.toBe(groupOf(1));
    expect(groupOf(4)).not.toBe(groupOf(1));
    expect(info(1)).toMatchObject({ title: 'Claude Code ①', color: 'blue' });
    expect(info(2)).toMatchObject({ title: 'Claude Code ②', color: 'green' });
    expect(info(4)).toMatchObject({ title: 'mock-model', color: 'cyan' });
    expect(g.list()).toHaveLength(3);
  });

  it('the chat keeps today’s title until told, and a tab a lane works in goes to the lane’s group, not the chat’s', async () => {
    const { g } = make();
    await g.sync([A([1])], [1, 2]);
    expect(info(2)).toMatchObject({ title: GROUP_TITLE, color: 'purple' });
    expect(info(1)).toMatchObject({ title: 'Claude Code ①' });
    expect(groupOf(1)).not.toBe(groupOf(2));
  });

  it('shows what a lane does in its group’s title', async () => {
    const { g } = make();
    await g.sync([A([1], { title: 'Claude Code ① · 클릭 중' })]);
    expect(info(1)!.title).toBe('Claude Code ① · 클릭 중');
    await g.sync([A([1])]);
    expect(info(1)!.title).toBe('Claude Code ①');
    expect(created).toBe(1);
  });

  it('turns a waiting lane’s group red with the ⚠ title, then back to the lane’s colour', async () => {
    const { g } = make();
    await g.sync([A([1], { title: 'Claude Code ① · 클릭 중' }), B([2])]);
    await g.sync([A([1], { title: 'Claude Code ① · 클릭 중', waiting: true }), B([2])]);
    expect(info(1)).toMatchObject({ title: '⚠ Claude Code ① · 승인 대기', color: 'red' });
    expect(info(2)).toMatchObject({ title: 'Claude Code ②', color: 'green' });
    await g.sync([A([1], { title: 'Claude Code ① · 클릭 중' }), B([2])]);
    expect(info(1)).toMatchObject({ title: 'Claude Code ① · 클릭 중', color: 'blue' });
    expect(created).toBe(2);
  });

  it('keeps an ended lane’s group with “name ✓” in the lane’s colour, and drops the lane once the group is gone', async () => {
    const { g, gone } = make();
    await g.sync([A([1, 2]), B([3])]);
    const ended = groupOf(1);
    // The lane ended: its tabs are released, its group stays.
    await g.sync([A([1, 2], { done: true }), B([3])]);
    expect(groupOf(1)).toBe(ended);
    expect(groupOf(2)).toBe(ended);
    expect(info(1)).toMatchObject({ title: 'Claude Code ① ✓', color: 'blue' });
    expect(info(3)).toMatchObject({ title: 'Claude Code ②' });
    await g.sync([A([], { done: true }), B([3])]);
    expect(groupOf(1)).toBe(ended);
    expect(gone).toEqual([]);

    // The user ungroups the ✓ tabs.
    await chrome.tabs.ungroup([1, 2]);
    await vi.waitFor(() => expect(gone).toEqual(['lane-1']));
    expect(g.list()).toHaveLength(1);
  });

  it('shows ✓ for a lane that ended before its group was made', async () => {
    const { g } = make();
    await g.sync([A([1], { done: true })]);
    expect(info(1)).toMatchObject({ title: 'Claude Code ① ✓' });
  });

  it('lets an ended lane with no tab go at once, and reports it once', async () => {
    const { g, gone } = make();
    await g.sync([A([], { done: true })]);
    await g.sync([A([], { done: true })]);
    expect(gone).toEqual(['lane-1']);
    expect(created).toBe(0);
  });

  it('does not put a tab the user ungrouped back, even when the lane still lists it', async () => {
    const { g, left } = make();
    await g.sync([A([1, 2])]);
    await settle();
    await chrome.tabs.ungroup(1);
    await vi.waitFor(() => expect(left).toEqual([['lane-1', 1]]));
    expect(groupOf(1)).toBe(-1);
    await g.sync([A([1, 2], { title: 'Claude Code ① · 클릭 중' })]);
    await g.sync([A([1, 2, 3])]);
    expect(groupOf(1)).toBe(-1);
    expect(groupOf(3)).toBe(groupOf(2));
    expect(info(2)!.title).toBe('Claude Code ①');
  });

  it('puts a tab back in the chat’s group when the panel adds it again after the user took it out', async () => {
    const { g, left } = make();
    await g.sync([], [1, 2]);
    await settle();
    await chrome.tabs.ungroup(2);
    await vi.waitFor(() => expect(left).toEqual([[undefined, 2]]));
    // Still listed: not regrouped. The panel drops it, then the user picks it again.
    await g.sync([], [1, 2]);
    expect(groupOf(2)).toBe(-1);
    await g.sync([], [1]);
    await g.sync([], [1, 2]);
    expect(groupOf(2)).toBe(groupOf(1));
  });

  it('puts a tab back in a lane’s group when the lane, having let go of it, is given it again (a re-pick)', async () => {
    const { g, left } = make();
    await g.sync([A([1, 2])]);
    await settle();
    await chrome.tabs.ungroup(2);
    await vi.waitFor(() => expect(left).toEqual([['lane-1', 2]]));
    // The panel releases it from the lane; later the user picks it again and the lane takes it.
    await g.sync([A([1])]);
    expect(groupOf(2)).toBe(-1);
    await g.sync([A([1, 2])]);
    expect(groupOf(2)).toBe(groupOf(1));
  });

  it('a tab another lane is given after the user took it out of the first lane’s group joins the new lane’s group', async () => {
    const { g, left } = make();
    await g.sync([A([1, 2]), B([3])]);
    await settle();
    await chrome.tabs.ungroup(2);
    await vi.waitFor(() => expect(left).toEqual([['lane-1', 2]]));
    await g.sync([A([1]), B([3, 2])]);
    expect(groupOf(2)).toBe(groupOf(3));
    // And back to the first lane later: a fresh join there too.
    await g.sync([A([1, 2]), B([3])]);
    expect(groupOf(2)).toBe(groupOf(1));
  });

  it('never regroups a tab the user took out of an ended lane’s group', async () => {
    const { g, left } = make();
    await g.sync([A([1, 2])]);
    await g.sync([A([1, 2], { done: true })]);
    await settle();
    await chrome.tabs.ungroup(2);
    await vi.waitFor(() => expect(left).toEqual([['lane-1', 2]]));
    await g.sync([A([1, 2], { done: true })]);
    await g.sync([A([1, 2], { done: true, title: 'x' })]);
    expect(groupOf(2)).toBe(-1);
    expect(info(1)).toMatchObject({ title: 'Claude Code ① ✓' });
  });

  it('a tab the user dragged into a lane’s group is that lane’s (and no other group’s)', async () => {
    const { g, joined } = make();
    await g.sync([A([1]), B([2])]);
    await settle();
    // Tab 2 is dragged from the second lane's group into the first's.
    setGroup(2, groupOf(1));
    await vi.waitFor(() => expect(joined).toEqual([['lane-1', 2]]));
    await g.sync([A([1, 2]), B([])]);
    expect(groupOf(2)).toBe(groupOf(1));
    expect(g.list()).toHaveLength(1);
  });

  it('makes one group per window for a lane whose tabs are in two windows', async () => {
    const { g } = make();
    await g.sync([A([1, 2, 5, 6]), B([3])]);
    expect(groupOf(1)).toBe(groupOf(2));
    expect(groupOf(5)).toBe(groupOf(6));
    expect(groupOf(1)).not.toBe(groupOf(5));
    expect(groups.get(groupOf(1))!.windowId).toBe(10);
    expect(groups.get(groupOf(5))!.windowId).toBe(20);
    expect(info(1)).toMatchObject({ title: 'Claude Code ①', color: 'blue' });
    expect(info(5)).toMatchObject({ title: 'Claude Code ①', color: 'blue' });
    expect(info(3)).toMatchObject({ title: 'Claude Code ②' });
    expect(g.list()).toHaveLength(3);
    // A lane that is waiting turns both of its groups red.
    await g.sync([A([1, 2, 5, 6], { waiting: true }), B([3])]);
    expect(info(1)!.color).toBe('red');
    expect(info(5)!.color).toBe('red');
  });

  it('makes no second group when syncs come quickly', async () => {
    const { g } = make();
    const syncs = [
      g.sync([A([1])]),
      g.sync([A([1, 2]), B([3])]),
      g.sync([A([1, 2]), B([3, 4])]),
      g.sync([A([1, 2, 5]), B([3, 4])]),
    ];
    await Promise.all(syncs);
    await g.sync([A([1, 2, 5]), B([3, 4])]);
    // Window 10: one group for each lane; window 20: the first lane's.
    expect(created).toBe(3);
    expect(g.list()).toHaveLength(3);
    expect(groupOf(1)).toBe(groupOf(2));
    expect(groupOf(3)).toBe(groupOf(4));
    expect(groups.size).toBe(3);
  });

  it('syncs that wait behind a running one are one sync', async () => {
    const { g } = make();
    const calls = vi.spyOn(chrome.tabs, 'group');
    await Promise.all([g.sync([A([1])]), g.sync([A([1, 2])]), g.sync([A([1, 2, 3])]), g.sync([A([1, 2, 3, 4])])]);
    // The first runs alone; the three behind it are one, so each tab is grouped in one call per window.
    expect(calls.mock.calls.length).toBeLessThanOrEqual(2);
    expect([1, 2, 3, 4].map(groupOf).every((x) => x === groupOf(1))).toBe(true);
    calls.mockRestore();
  });

  it('moves a tab from one lane’s group to another’s', async () => {
    const { g } = make();
    await g.sync([A([1, 2]), B([3])]);
    const first = groupOf(1);
    const second = groupOf(3);
    await g.sync([A([1]), B([3, 2])]);
    expect(groupOf(2)).toBe(second);
    expect(groupOf(1)).toBe(first);
    expect(groups.get(first)!.title).toBe('Claude Code ①');
    await g.sync([A([1, 2]), B([3])]);
    expect(groupOf(2)).toBe(first);
    expect(groups.size).toBe(2);
  });

  it('a tab handed over when the first lane has nothing else left ends that lane’s group', async () => {
    const { g } = make();
    await g.sync([A([1]), B([3])]);
    await g.sync([A([]), B([3, 1])]);
    expect(groupOf(1)).toBe(groupOf(3));
    expect(g.list()).toHaveLength(1);
  });

  it('keeps a tab only in one group when two lanes list it: the live lane’s, not an ended lane’s', async () => {
    const { g } = make();
    await g.sync([A([1, 2], { done: true }), B([2, 3])]);
    expect(groupOf(2)).toBe(groupOf(3));
    expect(groupOf(1)).not.toBe(groupOf(2));
    expect(info(1)).toMatchObject({ title: 'Claude Code ① ✓' });
  });

  it('a lane that is no longer listed loses its group', async () => {
    const { g } = make();
    await g.sync([A([1]), B([2])]);
    await g.sync([B([2])]);
    expect(groupOf(1)).toBe(-1);
    expect(groupOf(2)).toBeGreaterThan(0);
  });

  it('stop ungroups every group, ✓ ones too, and leaves the tabs', async () => {
    const { g } = make();
    await g.sync([A([1], { done: true }), B([2])], [3]);
    expect(g.list()).toHaveLength(3);
    await g.stop();
    expect([1, 2, 3].map(groupOf)).toEqual([-1, -1, -1]);
    expect(g.list()).toEqual([]);
    expect(tabs.size).toBe(6);
  });

  it('groups again after a stop', async () => {
    const { g } = make();
    await g.sync([A([1])]);
    await g.stop();
    await g.sync([A([1])]);
    expect(groupOf(1)).toBeGreaterThan(0);
    expect(info(1)).toMatchObject({ title: 'Claude Code ①' });
  });

  it('collapses every group in background mode, new ones too', async () => {
    const { g } = make();
    await g.sync([A([1])]);
    await g.setCollapsed(true);
    await g.sync([A([1]), B([2])]);
    await g.setCollapsed(true);
    expect(info(1)!.collapsed).toBe(true);
    expect(info(2)!.collapsed).toBe(true);
    await g.setCollapsed(false);
    await vi.waitFor(() => expect(info(2)!.collapsed).toBe(false));
  });
});
