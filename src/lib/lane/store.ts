/**
 * The lane model in one place: the registry and the tab owner table kept together, so a change
 * that touches both (ending a lane, handing a tab over) happens in one synchronous step. Every
 * method runs to the end before anything else can run, which makes assignments atomic: of two
 * concurrent connects, the one that gets here first gets the tab.
 */
import { chooseFirstTab, type FirstTabChoice, type TabOwnerFacts } from './first-tab';
import * as owners from './owners';
import * as reg from './registry';
import type { Lane, LaneActivity, LaneId, LaneSpec, PendingItem, TabId } from './types';

export type StoreClaim = owners.ClaimOutcome | { readonly ok: false; readonly reason: 'no-lane' };
export type StoreMove =
  | { readonly ok: true; readonly changed: boolean; readonly from?: LaneId; readonly version: number; readonly lastTabGone: boolean }
  | { readonly ok: false; readonly reason: 'no-lane' };

export interface EndResult {
  /** The lane as it is now: done. */
  readonly lane: Lane;
  /** Tabs it owned, now unowned and still open. */
  readonly releasedTabs: readonly TabId[];
  /** Approvals and requests that were waiting, to cancel. */
  readonly dropped: readonly PendingItem[];
}

export type FirstTabResult =
  | ({ readonly ok: true } & FirstTabAssignment)
  | { readonly ok: false; readonly reason: 'no-lane' }
  | { readonly ok: false; readonly reason: 'already-assigned'; readonly tabs: readonly TabId[] };

/** A tab the run's owner had was swapped for another id. */
export interface ReplaceEvent {
  readonly oldTab: TabId;
  readonly newTab: TabId;
  readonly owner: LaneId;
  /** The versions of the replacement and of the old tab. */
  readonly version: number;
  readonly previousVersion: number;
}

/** A tab stopped being a lane's: anything still running on it for that lane must stop (§4). */
/** A tab given to a lane. */
export interface TabTakenEvent {
  readonly lane: LaneId;
  readonly tab: TabId;
}

export interface TabLeftEvent {
  readonly lane: LaneId;
  readonly tab: TabId;
  readonly reason: 'released' | 'moved' | 'closed' | 'ended';
}

export interface FirstTabAssignment {
  readonly choice: FirstTabChoice;
  /** The previous owner when the tab was taken over; its runs and approvals for the tab must be cancelled. */
  readonly from?: LaneId;
  readonly version?: number;
}

export class LaneStore {
  private registry: reg.LaneRegistry = reg.emptyRegistry;
  private table: owners.OwnerTable = owners.emptyTable;
  /** The tabs an ended lane released, for its ✓ group: the owner table forgets them at once. */
  private readonly endedTabs = new Map<LaneId, readonly TabId[]>();
  private readonly replaceListeners = new Set<(e: ReplaceEvent) => void>();
  private readonly leftListeners = new Set<(e: TabLeftEvent) => void>();
  private readonly takenListeners = new Set<(e: TabTakenEvent) => void>();
  private readonly endListeners = new Set<(lane: LaneId) => void>();
  /** Lanes the user locked for saved info (workspaces §3.3). Only the panel's own UI sets it: no tool does. */
  private readonly savedInfoLocks = new Set<LaneId>();
  /** Lanes of calls no key vouched for (§3.4): saved info is locked for them and the user cannot unlock it. */
  private readonly unprovenLanes = new Set<LaneId>();
  /** The helper terminal session each terminal lane was proven to belong to (per-call proof), from its first proven call on. */
  private readonly terminalSessions = new Map<LaneId, string>();

  private readonly savedInfoListeners = new Set<() => void>();

  /**
   * Called (deferred) after a lane opened or ended or a lock changed: what an MCP client is offered depends on which live
   * lanes are locked for saved info. Returns the unsubscribe.
   */
  onSavedInfoChange(fn: () => void): () => void {
    this.savedInfoListeners.add(fn);
    return () => void this.savedInfoListeners.delete(fn);
  }

  private readonly lockListeners = new Set<(lane: LaneId) => void>();

  /** Called with the lane's id when the user locks a lane for saved info (not when it is unlocked). Returns the unsubscribe. */
  onLocked(fn: (lane: LaneId) => void): () => void {
    this.lockListeners.add(fn);
    return () => void this.lockListeners.delete(fn);
  }

  private savedInfoChanged(): void {
    if (this.savedInfoListeners.size === 0) return;
    queueMicrotask(() => {
      for (const fn of [...this.savedInfoListeners]) fn();
    });
  }

  /**
   * Every live MCP session's lane is locked for saved info (and there is one): then no client has a use for the saved-info
   * tools, and the list they are offered leaves them out. One unlocked lane, or none yet, offers them.
   */
  allMcpLanesLocked(): boolean {
    const mcp = this.list({ live: true }).filter((l) => l.owner.kind === 'mcp');
    return mcp.length > 0 && mcp.every((l) => this.savedInfoLocked(l.id));
  }

  /** Called with the lane's id whenever a live lane ends (what belongs to the lane elsewhere is let go). Returns the unsubscribe. */
  onEnd(fn: (lane: LaneId) => void): () => void {
    this.endListeners.add(fn);
    return () => void this.endListeners.delete(fn);
  }

  /** A new live lane. Chat lanes are one per conversation tab; the conversation id stays the history's key. */
  open(spec: LaneSpec): Lane {
    const step = reg.openLane(this.registry, spec);
    this.registry = step.state;
    this.savedInfoChanged();
    return step.result;
  }

  /** The live chat lane of a conversation tab (`view`) on a conversation, made if there is none. */
  ensureChat(conversation: string, view: string, client: string): Lane {
    const existing = this.chatLanes(conversation).find((l) => l.owner.kind === 'chat' && l.owner.view === view);
    return existing ?? this.open({ kind: 'chat', conversation, view, client });
  }

  /** A chat lane follows its model's name (see renameChatLane). True when the name changed. */
  renameChat(id: LaneId, client: string): boolean {
    const step = reg.renameChatLane(this.registry, id, client);
    this.registry = step.state;
    return step.result;
  }

  get(id: LaneId): Lane | undefined {
    return reg.getLane(this.registry, id);
  }

  list(opts: { live?: boolean } = {}): Lane[] {
    return reg.listLanes(this.registry, opts);
  }

  chatLanes(conversation: string): Lane[] {
    return this.list({ live: true }).filter((l) => l.owner.kind === 'chat' && l.owner.conversation === conversation);
  }

  laneOfSession(session: string): Lane | undefined {
    return this.list({ live: true }).find((l) => l.owner.kind === 'mcp' && l.owner.session === session);
  }

  laneOfRun(run: string): Lane | undefined {
    return this.list({ live: true }).find((l) => (l.owner.kind === 'delegate' || l.owner.kind === 'automation') && l.owner.run === run);
  }

  /** Ends a live lane: its tabs and pending items are released, and it stays listed as done. */
  end(id: LaneId): EndResult | undefined {
    const ended = reg.endLane(this.registry, id);
    if (!ended.result) return undefined;
    const dropped = owners.dropLane(this.table, id);
    this.registry = ended.state;
    this.table = dropped.state;
    this.endedTabs.set(id, dropped.result);
    this.savedInfoLocks.delete(id);
    this.unprovenLanes.delete(id);
    this.terminalSessions.delete(id);
    for (const tab of dropped.result) this.left({ lane: id, tab, reason: 'ended' });
    for (const fn of this.endListeners) fn(id);
    this.savedInfoChanged();
    return { lane: ended.result.lane, releasedTabs: dropped.result, dropped: ended.result.dropped };
  }

  /** Drops an ended lane from the list; the caller does this once the lane's ✓ group is gone. Refuses a live lane. */
  forget(id: LaneId): boolean {
    const step = reg.forgetLane(this.registry, id);
    this.registry = step.state;
    if (step.result) this.endedTabs.delete(id);
    return step.result;
  }

  /** The tabs a lane's tab group shows: a live lane's own, an ended lane's as they were when it ended. */
  groupTabs(id: LaneId): TabId[] {
    return this.get(id)?.done ? [...(this.endedTabs.get(id) ?? [])] : this.tabsOf(id);
  }

  /**
   * A call proved that this lane belongs to the panel terminal's session `session`. The first proof stays: a
   * lane never changes its session, and a session never takes a lane that is another's.
   */
  setTerminalSession(lane: LaneId, session: string): boolean {
    if (!this.live(lane) || this.terminalSessions.has(lane)) return false;
    for (const s of this.terminalSessions.values()) if (s === session) return false;
    this.terminalSessions.set(lane, session);
    return true;
  }

  terminalSessionOf(lane: LaneId): string | undefined {
    return this.terminalSessions.get(lane);
  }

  laneOfTerminalSession(session: string): LaneId | undefined {
    for (const [lane, s] of this.terminalSessions) if (s === session) return lane;
    return undefined;
  }

  /**
   * Whether saved info (the vault fill tools and personal access) is locked for the lane. It can only
   * narrow what the vault and the settings allow. A delegated run's lane is locked while its parent is.
   */
  savedInfoLocked(id: LaneId): boolean {
    if (this.savedInfoLocks.has(id) || this.unprovenLanes.has(id)) return true;
    const owner = this.get(id)?.owner;
    return owner?.kind === 'delegate' && owner.parent !== id && this.savedInfoLocked(owner.parent);
  }

  /** Whether the lane's calls were not proven to be its session's own (§3.4): it gets no tab and no rights. */
  isUnproven(id: LaneId): boolean {
    return this.unprovenLanes.has(id);
  }

  /** The lane belongs to calls that were not proven to be their session's own: it is locked for saved info for good. */
  markUnproven(id: LaneId): void {
    if (!this.live(id) || this.unprovenLanes.has(id)) return;
    this.unprovenLanes.add(id);
    this.savedInfoChanged();
  }

  /** The user's choice in the panel. A lane that is not live keeps no choice; an unproven lane stays locked. */
  setSavedInfoLocked(id: LaneId, locked: boolean): boolean {
    if (!this.live(id) || this.unprovenLanes.has(id) || this.savedInfoLocks.has(id) === locked) return false;
    if (locked) this.savedInfoLocks.add(id);
    else this.savedInfoLocks.delete(id);
    this.savedInfoChanged();
    if (locked) for (const fn of [...this.lockListeners]) fn(id);
    return true;
  }

  setActivity(id: LaneId, activity: LaneActivity): void {
    this.registry = reg.patchLane(this.registry, id, { activity });
  }

  addPending(id: LaneId, item: PendingItem): void {
    this.registry = reg.addPending(this.registry, id, item);
  }

  removePending(id: LaneId, itemId: string): void {
    this.registry = reg.removePending(this.registry, id, itemId);
  }

  private live(id: LaneId): Lane | undefined {
    const lane = this.get(id);
    return lane && !lane.done ? lane : undefined;
  }

  claim(lane: LaneId, tab: TabId): StoreClaim {
    if (!this.live(lane)) return { ok: false, reason: 'no-lane' };
    const step = owners.claimTab(this.table, lane, tab);
    this.table = step.state;
    if (step.result.ok) {
      // A lane that is given a tab has had its first one, however it came (§4: once they are all gone it opens a new tab).
      this.registry = reg.patchLane(this.registry, lane, { awaitingTab: false, firstTabAssigned: true });
      this.taken({ lane, tab });
    }
    return step.result;
  }

  release(lane: LaneId, tab: TabId): boolean {
    const step = owners.releaseTab(this.table, lane, tab);
    this.table = step.state;
    if (step.result) {
      // A chat lets go of its own tabs (New chat, the user's choice); only a tab closed or taken is lost.
      if (this.get(lane)?.kind !== 'chat') this.awaitTabIfEmpty(lane);
      this.left({ lane, tab, reason: 'released' });
    }
    return step.result;
  }

  /**
   * Gives the tab to `to`. The result names the previous owner so the caller can cancel its runs
   * and approvals for the tab. A previous owner left with no tab waits for one, unless the tab was lent.
   */
  move(tab: TabId, to: LaneId, opts: { lent?: boolean } = {}): StoreMove {
    if (!this.live(to)) return { ok: false, reason: 'no-lane' };
    const step = owners.moveTab(this.table, tab, to);
    this.table = step.state;
    const { from, version, changed } = step.result;
    this.registry = reg.patchLane(this.registry, to, { awaitingTab: false, firstTabAssigned: true });
    const lastTabGone = changed && from !== undefined && owners.tabsOf(this.table, from).length === 0;
    if (lastTabGone && from && !opts.lent && this.mayAwait(from)) this.registry = reg.patchLane(this.registry, from, { awaitingTab: true });
    if (changed && from !== undefined && from !== to) this.left({ lane: from, tab, reason: 'moved' });
    if (changed) this.taken({ lane: to, tab });
    return { ok: true, changed, ...(from ? { from } : {}), version, lastTabGone };
  }

  ownerOf(tab: TabId): LaneId | undefined {
    return owners.ownerOf(this.table, tab);
  }

  versionOf(tab: TabId): number {
    return owners.versionOf(this.table, tab);
  }

  ownership(tab: TabId): owners.Ownership | undefined {
    return owners.ownershipOf(this.table, tab);
  }

  tabsOf(lane: LaneId): TabId[] {
    return owners.tabsOf(this.table, lane);
  }

  aliasOf(lane: LaneId, tab: TabId): string | undefined {
    return owners.aliasOf(this.table, lane, tab);
  }

  /** The lane's alias numbers (tab id → n of "T<n>"), including those of tabs it no longer has. */
  aliasNumbers(lane: LaneId): ReadonlyMap<TabId, number> {
    return owners.laneAliases(this.table, lane);
  }

  /** "T1" inside this lane only. */
  resolve(lane: LaneId, alias: string): TabId | undefined {
    return owners.resolveAlias(this.table, lane, alias);
  }

  /** The tab was closed. If it was the owner's last, the owner's run stops and waits. */
  tabClosed(tab: TabId): owners.GoneOutcome {
    const step = owners.closeTab(this.table, tab);
    this.table = step.state;
    this.awaitIfLast(step.result);
    if (step.result.owner) this.left({ lane: step.result.owner, tab, reason: 'closed' });
    return step.result;
  }

  tabReplaced(oldTab: TabId, newTab: TabId): owners.ReplaceOutcome {
    const step = owners.replaceTab(this.table, oldTab, newTab);
    this.table = step.state;
    this.awaitIfLast(step.result);
    const { owner, replaced, version, previousVersion } = step.result;
    if (replaced && owner && version != null && previousVersion != null) {
      for (const f of [...this.replaceListeners]) f({ oldTab, newTab, owner, version, previousVersion });
    }
    return step.result;
  }

  /** Called after a tab of a lane was replaced by another id. Returns the way to stop listening. */
  onTabReplaced(f: (e: ReplaceEvent) => void): () => void {
    this.replaceListeners.add(f);
    return () => void this.replaceListeners.delete(f);
  }

  /** Called after a tab stopped being a lane's (released, moved away, closed, or its lane ended). Returns the way to stop listening. */
  onTabLeft(f: (e: TabLeftEvent) => void): () => void {
    this.leftListeners.add(f);
    return () => void this.leftListeners.delete(f);
  }

  private left(e: TabLeftEvent): void {
    for (const f of [...this.leftListeners]) f(e);
  }

  /** Reports each tab a lane is given (claimed, moved to it): whoever else works in it lets go (§4). */
  onTabTaken(f: (e: TabTakenEvent) => void): () => void {
    this.takenListeners.add(f);
    return () => void this.takenListeners.delete(f);
  }

  private taken(e: TabTakenEvent): void {
    for (const f of [...this.takenListeners]) f(e);
  }

  /** A tab coming back to the lane under a new id takes the alias it had there under `from`. */
  inheritAlias(lane: LaneId, from: TabId, to: TabId): void {
    this.table = owners.inheritAlias(this.table, lane, from, to);
  }

  /** A lane that has no tab waits for one. Returns whether it does. */
  awaitTabIfEmpty(id: LaneId): boolean {
    if (!this.live(id) || this.tabsOf(id).length > 0 || !this.mayAwait(id)) return false;
    this.registry = reg.patchLane(this.registry, id, { awaitingTab: true });
    return true;
  }

  /** The lane no longer waits for a tab (a chat that starts over). */
  stopAwaitingTab(id: LaneId): void {
    if (this.get(id)?.awaitingTab) this.registry = reg.patchLane(this.registry, id, { awaitingTab: false });
  }

  /**
   * Whether losing its last tab makes the lane wait for one. An idle chat with no tab waits for
   * nothing: it takes the viewed tab when the user sends. Only a chat at work waits (§4).
   */
  private mayAwait(id: LaneId): boolean {
    const lane = this.live(id);
    return !!lane && (lane.kind !== 'chat' || lane.activity !== 'idle');
  }

  private awaitIfLast(gone: owners.GoneOutcome): void {
    if (gone.owner && gone.lastTabGone && this.mayAwait(gone.owner)) this.registry = reg.patchLane(this.registry, gone.owner, { awaitingTab: true });
  }

  /** No other live proven MCP lane exists at all, whether or not it holds a tab; an unproven lane is never the first. */
  private isFirstMcp(lane: Lane): boolean {
    return lane.kind === 'mcp' && !this.unprovenLanes.has(lane.id) && !this.list({ live: true }).some((l) => l.kind === 'mcp' && l.id !== lane.id && !this.unprovenLanes.has(l.id));
  }

  private ownerFacts(tab: TabId): TabOwnerFacts | undefined {
    const id = this.ownerOf(tab);
    const lane = id ? this.get(id) : undefined;
    return lane ? { lane: lane.id, kind: lane.kind, activity: reg.activityOf(lane) } : undefined;
  }

  /** What assignFirstTab would choose now, changing nothing; undefined when it would refuse. */
  previewFirstTab(id: LaneId, pick: { picked?: TabId; viewed?: TabId }): FirstTabChoice | undefined {
    const lane = this.live(id);
    if (!lane || lane.firstTabAssigned || this.tabsOf(id).length > 0) return undefined;
    return chooseFirstTab({ ...pick, lane: id, ownerOf: (t) => this.ownerFacts(t), firstMcp: this.isFirstMcp(lane) });
  }

  /**
   * Chooses and claims a new lane's first tab in one step (§3.1). Only a lane with no tab that has
   * not been through this before may use it; a second call is refused and names the lane's tabs.
   * When the choice is a new tab, nothing is claimed: the caller opens the tab and claims it. That
   * call too counts as the lane's assignment.
   */
  assignFirstTab(id: LaneId, pick: { picked?: TabId; viewed?: TabId }): FirstTabResult {
    const lane = this.live(id);
    if (!lane) return { ok: false, reason: 'no-lane' };
    const tabs = this.tabsOf(id);
    if (lane.firstTabAssigned || tabs.length > 0) return { ok: false, reason: 'already-assigned', tabs };
    this.registry = reg.patchLane(this.registry, id, { firstTabAssigned: true });
    const choice = chooseFirstTab({ ...pick, lane: id, ownerOf: (t) => this.ownerFacts(t), firstMcp: this.isFirstMcp(lane) });
    if (choice.action === 'new-tab') return { ok: true, choice };
    const moved = this.move(choice.tab, id);
    if (!moved.ok) return { ok: false, reason: 'no-lane' };
    return { ok: true, choice, ...(choice.handover ? { from: choice.handover } : {}), version: moved.version };
  }
}
