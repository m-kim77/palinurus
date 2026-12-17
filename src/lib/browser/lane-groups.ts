/**
 * The tab strip's groups (workspaces §3, §7): one Chrome tab group per live lane, one for the chat's
 * own tabs, and a "✓" one per ended lane until the user ungroups it. Each is a ScopeGroup, which makes
 * the group in every window its tabs are in and follows what the user drags in or out.
 *
 * Syncs are queued and merged (a sync that finds another waiting behind the running one is the
 * same sync), and a ScopeGroup remembers its group in each window, so two quick syncs never make
 * two groups. A tab that moves from one lane to another is taken out of the first group before it
 * is put in the second. A tab the user took out of a group is not put back in it.
 */
import type { GroupColor } from '../activity/brand';
import type { LaneGroupInput } from '../lane';
import { CHAT_KEY, planGroups, type GroupLabel, type GroupTarget } from './lane-group-plan';
import { GROUP_TITLE, ScopeGroup } from './tabgroup';

export interface LaneGroupsHooks {
  /** The user dragged a tab into a group; `lane` is undefined for the chat's. Not called for an ended lane's. */
  onJoin: (lane: string | undefined, tabId: number) => void;
  /** The user took a tab out of a group. */
  onLeave: (lane: string | undefined, tabId: number) => void;
  /** An ended lane's last group is gone (the user ungrouped it, or its tabs closed). */
  onDoneGone: (lane: string) => void;
}

interface Entry {
  key: string;
  group: ScopeGroup;
  done: boolean;
  /** The tabs the user took out of this group. */
  left: Set<number>;
}

const same = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((x) => b.includes(x));

export class LaneGroups {
  private entries = new Map<string, Entry>();
  private lanes: readonly LaneGroupInput[] = [];
  private chat: readonly number[] = [];
  private chatLabel: GroupLabel = { title: GROUP_TITLE, color: 'purple' };
  private stopped = false;
  private collapsed = false;
  private queue: Promise<void> = Promise.resolve();
  private scheduled = false;
  /** A group could not be changed just now (the user is dragging): once it can, every group is looked at again. */
  private recheck = false;
  private force = false;
  /** Ended lanes whose group is gone: they are not made a group again before the panel lets go of them. */
  private gone = new Set<string>();
  private listeners = new Set<() => void>();

  constructor(private hooks: LaneGroupsHooks) {}

  /** Every group id of ours, for the background worker to ungroup when the panel closes (✓ groups too). */
  list(): number[] {
    return [...this.entries.values()].flatMap((e) => e.group.list());
  }

  onChange(f: () => void) {
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  }

  /** Shows `title` in `color` on the chat's group (now, and when it is made). */
  setChatLabel(title: string, color: GroupColor): void {
    this.chatLabel = { title, color };
    this.entries.get(CHAT_KEY)?.group.setLabel(title, color);
  }

  /** Group each lane's tabs in a group of its own, and the chat's tabs in theirs. */
  sync(lanes: readonly LaneGroupInput[], chat: readonly number[] = []): Promise<void> {
    this.stopped = false;
    this.lanes = lanes.map((l) => ({ ...l, tabIds: [...l.tabIds] }));
    this.chat = [...chat];
    // A tab the user took out of the chat's group is back once the panel lists it again (the user adds it there).
    const chatLeft = this.entries.get(CHAT_KEY)?.left;
    for (const tab of [...(chatLeft ?? [])]) if (!chat.includes(tab)) chatLeft?.delete(tab);
    // Likewise a live lane's: once the lane has let go of a tab the user took out, giving it to the
    // lane again (a re-pick, a move) is a fresh join. An ended lane's group never takes one back.
    for (const l of lanes) {
      if (l.done) continue;
      const laneLeft = this.entries.get(l.id)?.left;
      for (const tab of [...(laneLeft ?? [])]) if (!l.tabIds.includes(tab)) laneLeft?.delete(tab);
    }
    this.gone = new Set([...this.gone].filter((id) => lanes.some((l) => l.id === id)));
    return this.request();
  }

  /** Ungroup everything we grouped. */
  stop(): Promise<void> {
    this.stopped = true;
    this.lanes = [];
    this.chat = [];
    return this.request();
  }

  isCollapseDeferred(): boolean {
    return [...this.entries.values()].some((e) => e.group.isCollapseDeferred());
  }

  /** Keeps every group collapsed (background mode) or expanded (view mode). */
  setCollapsed(collapsed: boolean): Promise<void> {
    this.collapsed = collapsed;
    return Promise.all([...this.entries.values()].map((e) => e.group.setCollapsed(collapsed))).then(() => undefined);
  }

  handleActivated(tabId: number, windowId: number): Promise<void> {
    return Promise.all([...this.entries.values()].map((e) => e.group.handleActivated(tabId, windowId))).then(() => undefined);
  }

  handleUpdated(tabId: number, info: { groupId?: number }) {
    for (const e of [...this.entries.values()]) e.group.handleUpdated(tabId, info);
  }

  handleAttached(tabId: number) {
    for (const e of [...this.entries.values()]) e.group.handleAttached(tabId);
  }

  handleGroupRemoved(groupId: number) {
    for (const e of [...this.entries.values()]) e.group.handleGroupRemoved(groupId);
  }

  private request(): Promise<void> {
    if (!this.scheduled) {
      this.scheduled = true;
      this.queue = this.queue
        .then(() => {
          this.scheduled = false;
          return this.apply();
        })
        .catch(() => {});
    }
    return this.queue;
  }

  private async apply(): Promise<void> {
    const force = this.force;
    this.force = false;
    const plan = this.stopped ? [] : this.plan();
    const keys = new Set(plan.map((t) => t.key));
    for (const e of [...this.entries.values()]) {
      if (keys.has(e.key)) continue;
      this.entries.delete(e.key);
      await e.group.stop();
    }
    // A tab that leaves one group for another comes out of the first before the second takes it.
    for (const target of plan) {
      const e = this.entry(target);
      const have = e?.group.tabs() ?? [];
      const keep = have.filter((t) => target.tabs.includes(t));
      if (e && keep.length < have.length) await e.group.sync(keep);
    }
    for (const target of plan) {
      const e = this.entry(target);
      if (!e) continue;
      e.done = target.done;
      if (force || !same(e.group.tabs(), target.tabs) || this.empty(e)) await e.group.sync(target.tabs);
    }
    this.recheck = [...this.entries.values()].some((e) => e.group.isRetrying());
    this.changed();
  }

  private plan(): GroupTarget[] {
    return planGroups({
      lanes: this.lanes.filter((l) => !(l.done && this.gone.has(l.id))),
      chat: this.chat,
      held: (key) => {
        const e = this.entries.get(key);
        return e?.done ? e.group.tabs() : undefined;
      },
      left: (key) => this.entries.get(key)?.left ?? new Set(),
    });
  }

  /** An ended lane's group that holds nothing: a sync lets it report itself gone. */
  private empty(e: Entry): boolean {
    return e.done && e.group.list().length === 0 && !e.group.isRetrying();
  }

  /** The group's entry, made once it has something to hold (an ended lane's always: it reports itself gone when it has nothing). */
  private entry(target: GroupTarget): Entry | undefined {
    const label = target.label ?? (target.key === CHAT_KEY ? this.chatLabel : undefined);
    const known = this.entries.get(target.key);
    if (known) {
      if (label) known.group.setLabel(label.title, label.color);
      return known;
    }
    if (target.tabs.length === 0 && !target.done) return undefined;
    return this.make(target.key, label);
  }

  private make(key: string, label?: GroupLabel): Entry {
    const lane = key === CHAT_KEY ? undefined : key;
    const left = new Set<number>();
    const entry: Entry = {
      key,
      done: false,
      left,
      group: new ScopeGroup({
        onJoin: (id) => {
          left.delete(id);
          this.adopt(key, id);
          if (!entry.done) this.hooks.onJoin(lane, id);
        },
        onLeave: (id) => {
          left.add(id);
          this.hooks.onLeave(lane, id);
        },
      }),
    };
    if (label) entry.group.setLabel(label.title, label.color);
    void entry.group.setCollapsed(this.collapsed);
    entry.group.onChange(() => this.groupChanged(entry));
    this.entries.set(key, entry);
    return entry;
  }

  /** The user put a tab in a group: until the panel's next sync says so, it is that group's and no other's. */
  private adopt(key: string, tab: number) {
    const own = (id: string, tabs: readonly number[]) => (id === key ? (tabs.includes(tab) ? tabs : [...tabs, tab]) : tabs.filter((t) => t !== tab));
    this.lanes = this.lanes.map((l) => ({ ...l, tabIds: own(l.id, l.tabIds) }));
    this.chat = own(CHAT_KEY, this.chat);
  }

  private groupChanged(entry: Entry) {
    if (this.entries.get(entry.key) === entry && this.empty(entry)) {
      this.entries.delete(entry.key);
      this.gone.add(entry.key);
      this.hooks.onDoneGone(entry.key);
    }
    if (this.recheck && ![...this.entries.values()].some((e) => e.group.isRetrying())) {
      this.recheck = false;
      this.force = true;
      void this.request();
    }
    this.changed();
  }

  private changed() {
    for (const f of this.listeners) f();
  }
}
