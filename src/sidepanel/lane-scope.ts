/**
 * What a lane-backed target does to the lane store. The store is the truth: a tab is in the scope
 * when the lane owns it. A tab another lane owns is never taken here (moving one asks the user).
 */
import type { LaneId, LaneStore, TabId } from '../lib/lane';

export interface ScopeChange {
  /** The tabs of `next` the lane owns now, in `next`'s order, each once. */
  readonly kept: TabId[];
  /** The tabs of `next` it could not take: another lane owns them (or the lane ended). */
  readonly refused: TabId[];
  /** Whether the lane's tabs are different from before. */
  readonly changed: boolean;
}

/** The lane gets exactly `next`, minus the tabs another lane owns: new ones are claimed, missing ones released. */
export function setLaneScope(store: LaneStore, lane: LaneId, next: readonly TabId[]): ScopeChange {
  const before = store.tabsOf(lane);
  const unique = [...new Set(next)];
  const kept = unique.filter((tab) => store.claim(lane, tab).ok);
  for (const tab of before) if (!kept.includes(tab)) store.release(lane, tab);
  const after = store.tabsOf(lane);
  return { kept, refused: unique.filter((tab) => !kept.includes(tab)), changed: before.length !== after.length || before.some((tab) => !after.includes(tab)) };
}

/** The tabs of `ids` that are still open, in order: a saved or pinned tab id may name a tab closed since. */
export async function openTabs(ids: readonly TabId[]): Promise<TabId[]> {
  const found = await Promise.all(ids.map((id) => chrome.tabs.get(id).then((t) => !!t, () => false)));
  return ids.filter((_, i) => found[i]);
}

/** The lane lets go of these tabs, those it has. True when it let go of any. */
export function dropLaneTabs(store: LaneStore, lane: LaneId, drop: readonly TabId[]): boolean {
  let dropped = false;
  for (const tab of store.tabsOf(lane)) if (drop.includes(tab) && store.release(lane, tab)) dropped = true;
  return dropped;
}

/** The lane takes the tab unless another lane owns it. True when the tab is the lane's now. */
export function addLaneTab(store: LaneStore, lane: LaneId, tab: TabId): boolean {
  return store.claim(lane, tab).ok;
}

/**
 * The scope's order after the lane's tabs changed: tabs still owned keep their place (a swapped
 * tab takes its old tab's), tabs that are new go last. The store itself orders by alias, where a
 * tab that comes back has its old place; the scope puts it last, as the panel's scope always has.
 */
export function mergeOrder(prev: readonly TabId[], owned: readonly TabId[], swap?: { readonly from: TabId; readonly to: TabId }): TabId[] {
  const mapped = swap ? prev.map((t) => (t === swap.from ? swap.to : t)) : prev;
  const kept = mapped.filter((t) => owned.includes(t));
  return [...kept, ...owned.filter((t) => !kept.includes(t))];
}

/** The tab id of a `?tabId=N` the panel was opened with (tests, the panel opened as a page); anything else is ignored. */
export function pinnedTabFromSearch(search: string): TabId | undefined {
  const raw = new URLSearchParams(search).get('tabId');
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}
