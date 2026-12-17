/**
 * The tabs an MCP session works in are its lane's (workspaces §3.1, §4). The first call claims
 * them: the tab the user picked in the panel, else the one being viewed, else a new tab. Later
 * changes of the call's tab scope (open_tab, a tab a page opened, close_tab) go back to the lane.
 */
import { NOTE_NEW_TAB, type LaneId, type LaneStore, type TabId } from '../lane';

export { NOTE_NEW_TAB };
export const NOTE_TABS_GONE = 'This session has no tab left (they were closed), so it continues in a new tab.';

export type LaneStart =
  /** Work in these tabs (the lane's, T1 first). */
  | { readonly kind: 'tabs'; readonly tabs: readonly TabId[] }
  /** Open a blank tab for the lane, claim it and say why in the result. */
  | { readonly kind: 'new-tab'; readonly note: string }
  /** No tab at all to start from: nothing picked, nothing viewed. */
  | { readonly kind: 'no-tab' };

export interface LanePick {
  /** The tabs the user picked in the panel, in order; the first is the candidate. */
  readonly picked: readonly TabId[];
  /** The tab the user is viewing, unless it is the panel's own page. */
  readonly viewed?: TabId;
}

/**
 * The viewed tab is a candidate only when the user picked none, or picked one no other lane has:
 * when the picked tab is another session's, the next session starts in a new tab (§3.1 rule 3),
 * not in whatever the user happens to be looking at.
 */
function viewedCandidate(store: LaneStore, lane: LaneId, pick: LanePick): TabId | undefined {
  const picked = pick.picked[0];
  if (picked === undefined) return pick.viewed;
  const owner = store.ownerOf(picked);
  return owner !== undefined && owner !== lane ? undefined : pick.viewed;
}

/** What the lane's call works in; claims the first tab(s) on the lane's first call. */
export function laneStart(store: LaneStore, lane: LaneId, pick: LanePick): LaneStart {
  const tabs = store.tabsOf(lane);
  if (tabs.length > 0) return { kind: 'tabs', tabs };
  if (store.get(lane)?.firstTabAssigned) return { kind: 'new-tab', note: NOTE_TABS_GONE };
  if (pick.picked.length === 0 && pick.viewed === undefined) return { kind: 'no-tab' };
  const r = store.assignFirstTab(lane, { picked: pick.picked[0], viewed: viewedCandidate(store, lane, pick) });
  if (!r.ok) return r.reason === 'already-assigned' ? { kind: 'new-tab', note: NOTE_TABS_GONE } : { kind: 'no-tab' };
  if (r.choice.action === 'new-tab') return { kind: 'new-tab', note: r.choice.note ?? NOTE_NEW_TAB };
  // The user's other picked tabs come along, as today, unless another lane has them.
  if (r.choice.source === 'picked') for (const tab of pick.picked.slice(1)) store.claim(lane, tab);
  return { kind: 'tabs', tabs: store.tabsOf(lane) };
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
 * Brings the lane up to the call's scope, and takes out of the scope any tab the lane could not
 * claim (another lane's): the call never works in it. True when the scope was changed (its own
 * change report follows).
 */
export function keepScopeToLane(store: LaneStore, lane: LaneId, scope: LaneScope): boolean {
  const refused = syncLaneTabs(store, lane, scope.all());
  for (const tab of refused) scope.remove(tab);
  return refused.length > 0;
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
