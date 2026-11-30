/**
 * The chat's tabs as a Chrome tab group ("🤖 Pilot"), one per window, so the tab strip shows
 * which tabs the AI works in. It goes both ways: a tab the user drags into the group joins the
 * chat's tabs, and one dragged out leaves them. Tabs already in a group of the user's own, and
 * pinned tabs (which cannot be grouped), stay where they are.
 */

export const GROUP_TITLE = '🤖 Pilot';
const GROUP_COLOR = 'purple';

export interface ScopeGroupHooks {
  /** The user dragged this tab into the group. */
  onJoin: (tabId: number) => void;
  /** The user took this tab out of the group (not by moving it to another window). */
  onLeave: (tabId: number) => void;
}

type GroupInfo = { groupId?: number };

export class ScopeGroup {
  /** Our group in each window. */
  private groups = new Map<number, number>();
  /** Tabs we keep in a group, with the window they were in. */
  private placed = new Map<number, number>();
  private ids: number[] = [];
  private queue: Promise<void> = Promise.resolve();
  private listeners = new Set<() => void>();
  private stopped = false;
  /** A sync is moving tabs: the groupId changes it causes are ours, not the user's. */
  private busy = false;

  constructor(private hooks: ScopeGroupHooks) {}

  /** Our group ids, for the background worker to ungroup when the panel closes. */
  list(): number[] {
    return [...new Set(this.groups.values())];
  }

  onChange(f: () => void) {
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  }

  isOurs(groupId: number | undefined) {
    return groupId != null && groupId >= 0 && this.list().includes(groupId);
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
    return this.enqueue(() => this.apply());
  }

  /** chrome.tabs.onUpdated with a groupId change. */
  handleUpdated(tabId: number, info: GroupInfo) {
    if (info.groupId == null || this.stopped || this.busy) return;
    if (this.isOurs(info.groupId)) {
      if (!this.ids.includes(tabId)) {
        this.placed.set(tabId, -1);
        this.hooks.onJoin(tabId);
      }
      return;
    }
    const was = this.placed.get(tabId);
    if (was == null) return;
    this.placed.delete(tabId);
    void chrome.tabs
      .get(tabId)
      .then((tab) => {
        // Moved to another window: Chrome drops it from the group; put it in that window's group.
        if (was !== -1 && tab.windowId !== was && this.ids.includes(tabId)) return void this.enqueue(() => this.apply());
        if (this.ids.includes(tabId)) this.hooks.onLeave(tabId);
      })
      .catch(() => {});
  }

  /** chrome.tabGroups.onRemoved: the group went away (all its tabs closed or ungrouped). */
  handleGroupRemoved(groupId: number) {
    for (const [w, g] of this.groups) if (g === groupId) this.groups.delete(w);
    this.changed();
  }

  private enqueue(f: () => Promise<void>) {
    this.queue = this.queue.then(f).catch(() => {});
    return this.queue;
  }

  private async apply() {
    this.busy = true;
    try {
      await this.regroup();
    } finally {
      this.busy = false;
    }
    this.changed();
  }

  private async regroup() {
    const want = new Set(this.ids);
    // Tabs that left the chat leave the group. Forget them first, so the groupId change it
    // causes is not taken for the user dragging them out.
    for (const id of [...this.placed.keys()]) {
      if (want.has(id)) continue;
      this.placed.delete(id);
      const tab = await chrome.tabs.get(id).catch(() => null);
      if (tab && this.isOurs(tab.groupId)) await chrome.tabs.ungroup(id).catch(() => {});
    }
    const byWindow = new Map<number, number[]>();
    for (const id of want) {
      const tab = await chrome.tabs.get(id).catch(() => null);
      if (!tab || tab.pinned) continue;
      const mine = this.groups.get(tab.windowId);
      if (mine != null && tab.groupId === mine) {
        this.placed.set(id, tab.windowId);
        continue;
      }
      // In a group of the user's own: leave it there.
      if (tab.groupId != null && tab.groupId >= 0 && !this.isOurs(tab.groupId)) continue;
      byWindow.set(tab.windowId, [...(byWindow.get(tab.windowId) ?? []), id]);
    }
    for (const [windowId, tabIds] of byWindow) {
      for (const id of tabIds) this.placed.set(id, windowId);
      let groupId = this.groups.get(windowId);
      if (groupId != null && !(await chrome.tabGroups.get(groupId).catch(() => null))) groupId = undefined;
      try {
        const ids = tabIds as [number, ...number[]];
        if (groupId != null) {
          await chrome.tabs.group({ groupId, tabIds: ids });
        } else {
          const created: number = await chrome.tabs.group({ tabIds: ids, createProperties: { windowId } });
          this.groups.set(windowId, created);
          await chrome.tabGroups.update(created, { title: GROUP_TITLE, color: GROUP_COLOR }).catch(() => {});
        }
      } catch {
        for (const id of tabIds) this.placed.delete(id);
      }
    }
    // Groups left empty disappear by themselves; forget them.
    for (const [w, g] of [...this.groups]) {
      if (!(await chrome.tabGroups.get(g).catch(() => null))) this.groups.delete(w);
    }
  }

  private changed() {
    for (const f of this.listeners) f();
  }
}
