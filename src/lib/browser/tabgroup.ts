/**
 * One set of tabs as a Chrome tab group, one per window, titled with who works there and what
 * it does ("Sonnet 5.5 · 클릭 중"; "🤖 Pilot" until told), so the tab strip shows
 * which tabs the AI works in. The chat's tabs and each lane's are one of these each, kept
 * together by LaneGroups (lane-groups.ts). It goes both ways: a tab the user drags into the group joins the
 * chat's tabs, and one dragged out leaves them. Tabs already in a group of the user's own, and
 * pinned tabs (which cannot be grouped), stay where they are.
 */

import type { GroupColor } from '../activity/brand';

export const GROUP_TITLE = '🤖 Pilot';
const GROUP_COLOR: GroupColor = 'purple';
type Placement = { windowId: number; groupId: number };

export interface ScopeGroupHooks {
  /** The user dragged this tab into the group. */
  onJoin: (tabId: number) => void;
  /** The user took this tab out of the group (not by moving it to another window). */
  onLeave: (tabId: number) => void;
}

type GroupInfo = { groupId?: number };

/** Stands for "the group being created" in what a sync expects a tab's groupId to become. */
const NEW_GROUP = -2;
/** How long a groupId change a sync made is waited for. */
const EXPECT_MS = 5000;

export class ScopeGroup {
  /** The group we use in each window. */
  private groups = new Map<number, number>();
  /**
   * Every group we made that still exists. Usually one per window, but a tab dragged out of the
   * strip and back can bring a second one along; the next sync merges it into the first.
   */
  private owned = new Set<number>();
  /** Last confirmed placement, retained across group removal until the next sync. */
  private placed = new Map<number, Placement>();
  private ids: number[] = [];
  private queue: Promise<void> = Promise.resolve();
  private listeners = new Set<() => void>();
  private stopped = false;
  /**
   * The groupId changes a sync made and Chrome has not reported yet: those events are ours.
   * Every other change is the user's, even one that happens while a sync runs.
   */
  private expected = new Map<number, { groupId: number; at: number }>();
  /** Chrome refused a change (the user is dragging a tab): the sync runs again shortly. */
  private retry?: ReturnType<typeof setTimeout>;
  private retries = 0;
  /** The title and colour our groups show now (who works, and what it does). */
  private title = GROUP_TITLE;
  private color: GroupColor = GROUP_COLOR;
  /** Whether our groups should stay collapsed (background mode). */
  private wantCollapsed = false;
  /** True when background mode wants to collapse a group that currently holds the active tab. */
  private collapseDeferred = false;

  constructor(private hooks: ScopeGroupHooks) {}

  /** Our group ids, for the background worker to ungroup when the panel closes. */
  list(): number[] {
    return [...this.owned];
  }

  /** The tabs the group is meant to hold now (what the last sync asked for, and tabs the user dragged in or out since). */
  tabs(): number[] {
    return [...this.ids];
  }

  /** Whether a sync Chrome refused is waiting to be tried again. */
  isRetrying(): boolean {
    return this.retry !== undefined;
  }

  /** Shows `title` in `color` on our groups (now, and on groups made later). */
  setLabel(title: string, color: GroupColor): void {
    if (title === this.title && color === this.color) return;
    this.title = title;
    this.color = color;
    for (const g of this.owned) void chrome.tabGroups?.update(g, { title, color }).catch(() => {});
  }

  /** Whether a background-mode collapse is waiting for the user to switch away from a tab in our group. */
  isCollapseDeferred(): boolean {
    return this.collapseDeferred;
  }

  /** Keeps our groups collapsed (background mode) or expanded (view mode). */
  setCollapsed(collapsed: boolean): Promise<void> {
    if (this.wantCollapsed === collapsed) return this.queue;
    this.wantCollapsed = collapsed;
    if (!collapsed && this.collapseDeferred) {
      this.collapseDeferred = false;
      this.changed();
    }
    return this.enqueue(() => this.syncCollapse());
  }

  /** chrome.tabs.onActivated: collapse our groups once the user leaves them. */
  handleActivated(_tabId: number, _windowId: number): Promise<void> {
    if (this.stopped || !this.wantCollapsed || this.owned.size === 0) return this.queue;
    return this.enqueue(() => this.syncCollapse());
  }

  onChange(f: () => void) {
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  }

  isOurs(groupId: number | undefined) {
    return groupId != null && groupId >= 0 && this.owned.has(groupId);
  }

  /** Group exactly these tabs (in the background, one sync at a time). */
  sync(ids: number[]): Promise<void> {
    this.stopped = false;
    this.ids = [...ids];
    return this.enqueue(() => this.apply());
  }

  /** Ungroup everything we grouped. */
  stop(): Promise<void> {
    this.stopped = true;
    this.ids = [];
    if (this.collapseDeferred) {
      this.collapseDeferred = false;
      this.changed();
    }
    return this.enqueue(() => this.apply());
  }

  /** chrome.tabs.onUpdated with a groupId change. */
  handleUpdated(tabId: number, info: GroupInfo) {
    if (info.groupId == null) return;
    const exp = this.expected.get(tabId);
    if (exp && Date.now() - exp.at < EXPECT_MS && (exp.groupId === info.groupId || (exp.groupId === NEW_GROUP && info.groupId >= 0))) {
      this.expected.delete(tabId);
      return;
    }
    if (this.stopped) return;
    if (this.isOurs(info.groupId)) {
      if (!this.ids.includes(tabId)) {
        // Counted at once, so a sync already queued neither ungroups it nor reports it again.
        this.ids.push(tabId);
        this.placed.set(tabId, { windowId: -1, groupId: info.groupId });
        this.hooks.onJoin(tabId);
      } else if (this.groups.get(this.placed.get(tabId)?.windowId ?? -1) !== info.groupId) {
        // Into another group of ours (one that came along with a dragged tab): merge them.
        void this.enqueue(() => this.apply());
      }
      return;
    }
    const was = this.placed.get(tabId);
    if (was == null) return;
    void chrome.tabs
      .get(tabId)
      .then((tab) => {
        // A later sync or drag may have superseded this event while tabs.get was pending.
        if (this.placed.get(tabId) !== was || this.isOurs(tab.groupId)) return;
        if (was.windowId >= 0 && tab.windowId !== was.windowId && this.ids.includes(tabId)) return void this.enqueue(() => this.apply());
        this.placed.delete(tabId);
        if (!this.ids.includes(tabId)) return;
        // Left at once, so a sync already queued does not put it back in the group.
        this.ids = this.ids.filter((x) => x !== tabId);
        this.hooks.onLeave(tabId);
      })
      .catch(() => {
        if (this.placed.get(tabId) === was) this.placed.delete(tabId);
      });
  }

  /** chrome.tabs.onAttached: a tab (or a whole group of ours, dragged) arrived in a window. */
  handleAttached(tabId: number) {
    // Queue behind any in-flight sync. Its snapshot may predate this move.
    if (this.stopped) return;
    if (this.ids.includes(tabId) || this.placed.has(tabId)) void this.enqueue(() => this.apply());
  }

  /** chrome.tabGroups.onRemoved: the group went away (all its tabs closed or ungrouped). */
  handleGroupRemoved(groupId: number) {
    this.owned.delete(groupId);
    for (const [w, g] of this.groups) if (g === groupId) this.groups.delete(w);
    if (this.owned.size === 0) this.collapseDeferred = false;
    this.changed();
  }

  private expect(tabIds: number[], groupId: number) {
    for (const id of tabIds) this.expected.set(id, { groupId, at: Date.now() });
  }

  private enqueue(f: () => Promise<void>) {
    this.queue = this.queue.then(f).catch(() => {});
    return this.queue;
  }

  private async apply() {
    clearTimeout(this.retry);
    this.retry = undefined;
    const result = await this.regroup();
    // Tabs the user had put in a second group of ours are the chat's too (counted here first, so
    // the groupId event of the merge is not taken for another join).
    for (const id of result.joined) {
      if (this.ids.includes(id)) continue;
      this.ids.push(id);
      this.hooks.onJoin(id);
    }
    await this.syncCollapse();
    if (result.ok) this.retries = 0;
    else if (this.retries++ < 10) this.retry = setTimeout(() => void this.enqueue(() => this.apply()), 500);
    this.changed();
  }

  /** Reconciles each owned group's collapsed state; never calls update when already in the target state. */
  private async syncCollapse(): Promise<void> {
    if (!chrome.tabGroups) return;
    if (this.stopped || this.owned.size === 0) {
      if (this.collapseDeferred) {
        this.collapseDeferred = false;
        this.changed();
      }
      return;
    }
    if (!this.wantCollapsed) {
      for (const g of [...this.owned]) {
        const info = await chrome.tabGroups.get(g).catch(() => null);
        if (info?.collapsed) {
          await chrome.tabGroups.update(g, { collapsed: false }).catch(() => {});
        }
      }
      if (this.collapseDeferred) {
        this.collapseDeferred = false;
        this.changed();
      }
      return;
    }
    let deferred = false;
    for (const g of [...this.owned]) {
      const info = await chrome.tabGroups.get(g).catch(() => null);
      if (!info) continue;
      const inside = await chrome.tabs.query({ groupId: g }).catch(() => [] as chrome.tabs.Tab[]);
      if (inside.some((t) => t.active)) {
        deferred = true;
        continue;
      }
      if (!info.collapsed) {
        await chrome.tabGroups.update(g, { collapsed: true }).catch(() => {});
      }
    }
    if (deferred !== this.collapseDeferred) {
      this.collapseDeferred = deferred;
      this.changed();
    }
  }

  /** Whether grouping can work in this window (popups and app windows cannot hold groups). */
  private async normalWindow(windowId: number) {
    const w = await chrome.windows?.get(windowId).catch(() => null);
    return !w?.type || w.type === 'normal';
  }

  /** Chrome can assign a new ID to a group moved between windows. Only reclaim a whole
   * previously managed group. A partial move or extra tabs leave ownership uncertain. */
  private async recoverMovedGroups(want: Set<number>) {
    const previous = new Map<number, Set<number>>();
    for (const [id, { groupId }] of this.placed) {
      let members = previous.get(groupId);
      if (!members) previous.set(groupId, (members = new Set()));
      members.add(id);
    }
    for (const [source, members] of previous) {
      const [id] = members;
      const was = this.placed.get(id);
      if (!was || was.windowId < 0 || !want.has(id)) continue;
      const tab = await chrome.tabs.get(id).catch(() => null);
      if (!tab || tab.windowId === was.windowId || tab.groupId == null || tab.groupId < 0 || this.isOurs(tab.groupId)) continue;
      const inside = await chrome.tabs.query({ groupId: tab.groupId }).catch(() => null);
      if (!inside || inside.length !== members.size || this.stopped) continue;
      const matches = inside.every((t) => {
        if (t.id == null || t.windowId !== tab.windowId || !members.has(t.id) || !want.has(t.id) || !this.ids.includes(t.id)) return false;
        const last = this.placed.get(t.id);
        return last?.groupId === source && last.windowId === was.windowId;
      });
      if (matches) this.owned.add(tab.groupId);
    }
  }

  private async regroup(): Promise<{ ok: boolean; joined: number[] }> {
    let ok = true;
    const joined: number[] = [];
    const want = new Set(this.ids);
    await this.recoverMovedGroups(want);
    // Where our groups are now: a group dragged along with a tab can be in another window.
    const windowOf = new Map<number, number>();
    for (const g of [...this.owned]) {
      const info = await chrome.tabGroups.get(g).catch((e) => {
        if (/no group/i.test(String((e as Error)?.message ?? e))) this.owned.delete(g);
        return null;
      });
      if (info) windowOf.set(g, info.windowId);
    }
    // One group per window: the one used there so far, else one that arrived.
    const primary = new Map<number, number>();
    for (const [w, g] of this.groups) if (windowOf.get(g) === w) primary.set(w, g);
    for (const [g, w] of windowOf) if (!primary.has(w)) primary.set(w, g);
    this.groups = primary;

    // Tabs that left the chat leave the group. Forget them first, so the groupId change it
    // causes is not taken for the user dragging them out.
    // One Chrome refuses to ungroup now stays placed, so the next try ungroups it.
    const leaving = new Set<number>();
    for (const id of [...this.placed.keys()]) {
      if (want.has(id)) continue;
      const tab = await chrome.tabs.get(id).catch(() => null);
      if (tab && this.isOurs(tab.groupId)) {
        this.expect([id], -1);
        if (!(await chrome.tabs.ungroup(id).then(() => true, () => false))) {
          this.expected.delete(id);
          leaving.add(id);
          ok = false;
          continue;
        }
      }
      this.placed.delete(id);
    }
    // Tabs in a group of ours that the chat does not have yet: the user dragged them there (into
    // a second group that came along, or at a moment Chrome's event was missed).
    for (const g of windowOf.keys()) {
      if (this.stopped) continue;
      const inside = await chrome.tabs.query({ groupId: g }).catch(() => [] as chrome.tabs.Tab[]);
      for (const t of inside) if (t.id != null && !want.has(t.id) && !leaving.has(t.id)) {
        want.add(t.id);
        joined.push(t.id);
      }
    }
    const byWindow = new Map<number, number[]>();
    for (const id of want) {
      const tab = await chrome.tabs.get(id).catch(() => null);
      if (!tab || tab.pinned) {
        this.placed.delete(id);
        continue;
      }
      const mine = this.groups.get(tab.windowId);
      if (mine != null && tab.groupId === mine) {
        this.placed.set(id, { windowId: tab.windowId, groupId: mine });
        continue;
      }
      // In a group of the user's own: leave it there. A second group of ours is merged below.
      if (tab.groupId != null && tab.groupId >= 0 && !this.isOurs(tab.groupId)) {
        this.placed.delete(id);
        continue;
      }
      byWindow.set(tab.windowId, [...(byWindow.get(tab.windowId) ?? []), id]);
    }
    for (const [windowId, tabIds] of byWindow) {
      if (!(await this.normalWindow(windowId))) continue;
      const groupId = this.groups.get(windowId);
      try {
        const ids = tabIds as [number, ...number[]];
        if (groupId != null) {
          this.expect(ids, groupId);
          await chrome.tabs.group({ groupId, tabIds: ids });
          for (const id of ids) this.placed.set(id, { windowId, groupId });
        } else {
          this.expect(ids, NEW_GROUP);
          const created: number = await chrome.tabs.group({ tabIds: ids, createProperties: { windowId } });
          for (const id of ids) this.placed.set(id, { windowId, groupId: created });
          this.owned.add(created);
          this.groups.set(windowId, created);
          await chrome.tabGroups.update(created, { title: this.title, color: this.color }).catch(() => {});
        }
      } catch {
        // Most often "Tabs cannot be edited right now (user may be dragging a tab)".
        ok = false;
        for (const id of tabIds) {
          this.placed.delete(id);
          this.expected.delete(id);
        }
      }
    }
    // Groups left empty disappear by themselves; forget them.
    for (const g of [...this.owned]) {
      if (await chrome.tabGroups.get(g).catch(() => null)) continue;
      this.owned.delete(g);
      for (const [w, x] of this.groups) if (x === g) this.groups.delete(w);
    }
    return { ok, joined };
  }

  private changed() {
    for (const f of this.listeners) f();
  }
}
