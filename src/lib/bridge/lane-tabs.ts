/**
 * The tabs an MCP session works in are its lane's (workspaces §3.1, §4). The first browser call
 * claims them: the tab the user picked in the panel if no other lane has it, else the one being
 * viewed if no other lane has that, else a new tab. Later changes of the call's tab scope
 * (open_tab, a tab a page opened, close_tab) go back to the lane; a tab the lane loses meanwhile
 * (the user ungrouped it, another lane took it) leaves the call at once.
 */
import { activityOf, NOTE_NEW_TAB, NOTE_VIEWED_TAKEN, type LaneId, type LaneStore, type TabId } from '../lane';

export { NOTE_NEW_TAB, NOTE_VIEWED_TAKEN };
export const NOTE_NOTHING_PICKED = 'No tab was picked or viewed, so this session started in a new tab.';
export const NOTE_TABS_GONE = 'This session has no tab left (they were closed), so it continues in a new tab.';

export type LaneStart =
  /**
   * Work in these tabs (the lane's, T1 first). `adopted`: tabs the lane took just now. `current`:
   * where the call starts, when the user's pick says so (else where the lane's last call ended).
   */
  | { readonly kind: 'tabs'; readonly tabs: readonly TabId[]; readonly adopted: readonly TabId[]; readonly current?: TabId }
  /** Open a blank tab for the lane, then commit it with commitNewTab, and say why in the result. */
  | { readonly kind: 'new-tab'; readonly note: string }
  /** No tab at all to start from: nothing picked, nothing viewed. */
  | { readonly kind: 'no-tab' };

export interface LanePick {
  /** The tabs the user picked in the panel, in order; the first is the candidate. */
  readonly picked: readonly TabId[];
  /** The tab the user is viewing, unless it is the panel's own page. */
  readonly viewed?: TabId;
  /**
   * The tabs the user picked in the panel's picker since the last call, latest last: not tabs the
   * chat opened, not a scope restored with a conversation. The only session follows these.
   */
  readonly fresh?: readonly TabId[];
}

/** Live MCP lanes: with only one, it follows the user's picks as a session did before lanes (§3.1). */
export function soleMcpLane(store: LaneStore, lane: LaneId): boolean {
  // An unproven lane neither follows the picks nor stops a proven one from doing so.
  const live = store.list({ live: true }).filter((l) => l.kind === 'mcp' && !store.isUnproven(l.id));
  return live.length === 1 && live[0].id === lane;
}

/**
 * The §3.1 handover: the first MCP session (no other live one) takes the tab from the direct chat
 * that has it, only while that chat is idle (not running, paused or waiting for the user). The tab
 * moves between the lanes in one step. True when it is the session's now.
 */
export function handOverFromChat(store: LaneStore, lane: LaneId, tab: TabId): boolean {
  const owner = store.ownerOf(tab);
  const from = owner === undefined ? undefined : store.get(owner);
  if (!from || from.kind !== 'chat' || activityOf(from) !== 'idle' || !soleMcpLane(store, lane)) return false;
  return store.move(tab, lane).ok;
}

/** Takes the picked tabs no lane has, and those the handover rule lets it take from the chat; returns those it took. */
function adoptPicked(store: LaneStore, lane: LaneId, picked: readonly TabId[]): TabId[] {
  return picked.filter((tab) => (store.ownerOf(tab) === undefined ? store.claim(lane, tab).ok : handOverFromChat(store, lane, tab)));
}

function otherLaneHasTabs(store: LaneStore, lane: LaneId): boolean {
  return store.list({ live: true }).some((l) => l.id !== lane && store.tabsOf(l.id).length > 0);
}

function tabs(store: LaneStore, lane: LaneId, adopted: readonly TabId[] = [], current?: TabId): LaneStart {
  return { kind: 'tabs', tabs: store.tabsOf(lane), adopted, ...(current !== undefined ? { current } : {}) };
}

/**
 * The only session follows the user's new picks: it takes those no lane has, and starts in the
 * latest pick that is its own now (one it just took, or one it had: a re-pick moves it there).
 */
function following(store: LaneStore, lane: LaneId, fresh: readonly TabId[]): { adopted: TabId[]; current?: TabId } {
  const adopted = adoptPicked(store, lane, fresh);
  const current = [...fresh].reverse().find((tab) => store.ownerOf(tab) === lane);
  return { adopted, ...(current !== undefined ? { current } : {}) };
}

/**
 * What the lane's call works in. A lane that has tabs keeps them; as the only MCP session it also
 * takes the tabs the user picked since (today's behavior: the session works in the user's pick).
 * A lane's first call claims its first tab(s); when that needs a new tab nothing is claimed or
 * marked yet, so a call refused before the tab exists leaves the lane as it was.
 */
export function laneStart(store: LaneStore, lane: LaneId, pick: LanePick): LaneStart {
  // Following the user's picks is for a lane that has had its first tab: the first one always goes
  // through assignFirstTab, which marks the lane assigned (§4: a lane whose tabs are all gone later
  // opens a new tab instead of taking the viewed one).
  const fresh = soleMcpLane(store, lane) ? (pick.fresh ?? []) : [];
  if (store.tabsOf(lane).length > 0) {
    const follow = following(store, lane, fresh);
    return tabs(store, lane, follow.adopted, follow.current);
  }
  if (store.get(lane)?.firstTabAssigned) {
    const follow = following(store, lane, fresh);
    return follow.adopted.length ? tabs(store, lane, follow.adopted, follow.current) : { kind: 'new-tab', note: NOTE_TABS_GONE };
  }
  // Nothing picked or viewed. When other lanes have tabs, the user's pick went to one of them (the
  // chat let go of it): as with a taken pick, the lane starts in a new tab of its own.
  if (pick.picked.length === 0 && pick.viewed === undefined) return otherLaneHasTabs(store, lane) ? { kind: 'new-tab', note: NOTE_NOTHING_PICKED } : { kind: 'no-tab' };
  const first = { picked: pick.picked[0], viewed: pick.viewed };
  const preview = store.previewFirstTab(lane, first);
  if (!preview) return { kind: 'no-tab' };
  if (preview.action === 'new-tab') return { kind: 'new-tab', note: preview.note ?? NOTE_NEW_TAB };
  const r = store.assignFirstTab(lane, first);
  if (!r.ok || r.choice.action !== 'claim') return { kind: 'no-tab' };
  // The user's other picked tabs come along, as today, unless another lane has them.
  const others = r.choice.source === 'picked' ? adoptPicked(store, lane, pick.picked.slice(1)) : [];
  return tabs(store, lane, [r.choice.tab, ...others], r.choice.tab);
}

export type NewTabCommit =
  /** The blank tab is the lane's now. */
  | { readonly kind: 'claimed' }
  /** Meanwhile a picked or viewed tab came free and the lane took it: the blank tab is nobody's. */
  | { readonly kind: 'took-other'; readonly tabs: readonly TabId[] }
  /** The lane ended meanwhile. */
  | { readonly kind: 'gone' };

/** The lane's new blank tab exists: it becomes the lane's (and counts as its first assignment). */
export function commitNewTab(store: LaneStore, lane: LaneId, opened: TabId, pick: LanePick): NewTabCommit {
  if (!store.get(lane)?.firstTabAssigned && store.tabsOf(lane).length === 0) {
    const r = store.assignFirstTab(lane, { picked: pick.picked[0], viewed: pick.viewed });
    if (!r.ok && r.reason === 'no-lane') return { kind: 'gone' };
    if (r.ok && r.choice.action === 'claim') return { kind: 'took-other', tabs: store.tabsOf(lane) };
  }
  return store.claim(lane, opened).ok ? { kind: 'claimed' } : { kind: 'gone' };
}

/**
 * The call's scope changed: tabs it gained are claimed for the lane (never taken from another
 * lane), tabs it lost are released. Returns the tabs it could not claim.
 */
export function syncLaneTabs(store: LaneStore, lane: LaneId, scope: readonly TabId[]): TabId[] {
  const refused = scope.filter((tab) => !store.claim(lane, tab).ok);
  for (const tab of store.tabsOf(lane)) if (!scope.includes(tab)) store.release(lane, tab);
  return refused;
}

/** The part of a tab scope a lane's call changes. */
export interface LaneScope {
  all(): TabId[];
  remove(id: TabId): void;
}

/**
 * Keeps a running call's tab scope and its lane in step. Only tabs the scope gains are claimed
 * (never another lane's: those leave the scope again), and only tabs it loses are released. A tab
 * the lane lost by other means (the user ungrouped it, closed it, another lane took it) is revoked:
 * it leaves the scope, and no later change of the scope claims it back.
 */
export class LaneScopeSync {
  private known: ReadonlySet<TabId>;

  constructor(
    private readonly store: LaneStore,
    private readonly lane: LaneId,
    initial: readonly TabId[],
  ) {
    this.known = new Set(initial);
  }

  /** The scope changed. True when it was changed back (its own change report follows). */
  apply(scope: LaneScope): boolean {
    const now = scope.all();
    const added = now.filter((t) => !this.known.has(t));
    const removed = [...this.known].filter((t) => !now.includes(t));
    const refused = added.filter((t) => !this.store.claim(this.lane, t).ok);
    this.known = new Set(now.filter((t) => !refused.includes(t)));
    for (const t of removed) this.store.release(this.lane, t);
    for (const t of refused) scope.remove(t);
    return refused.length > 0;
  }

  /** The lane lost the tab: the call loses it too. True when the call had it. */
  revoke(tab: TabId, scope: LaneScope): boolean {
    const had = this.known.has(tab) || scope.all().includes(tab);
    this.known = new Set([...this.known].filter((t) => t !== tab));
    scope.remove(tab);
    return had;
  }
}

/** Every live lane's tabs, for the tab group. */
export function liveLaneTabs(store: LaneStore): TabId[] {
  return store.list({ live: true }).flatMap((l) => store.tabsOf(l.id));
}

/**
 * How a tab list changed: tabs removed, and tabs swapped for new ids (a discard or prerender gives
 * a tab a new id). A change that both adds and removes the same number of tabs is a swap, in order.
 */
export function scopeEdit(before: readonly TabId[], after: readonly TabId[]): { removed: TabId[]; replaced: [TabId, TabId][] } {
  const removed = before.filter((t) => !after.includes(t));
  const added = after.filter((t) => !before.includes(t));
  if (added.length > 0 && added.length === removed.length) return { removed: [], replaced: removed.map((t, i) => [t, added[i]]) };
  return { removed, replaced: [] };
}
