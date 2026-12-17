import { useCallback, useEffect, useRef, useState } from 'react';
import type { LaneId, TabId } from '../lib/lane';
import type { TargetTab } from './hooks';
import { addLaneTab, dropLaneTabs, mergeOrder, setLaneScope } from './lane-scope';
import type { PanelLanes } from './lanes';
import { PickLog } from './pick-log';
import { useTabInfo, useViewedTab } from './tab-info';

export interface LaneTargetOptions {
  /** A tab the panel was opened on (`?tabId=`, see pinnedTabFromSearch): the lane starts with it, if it has no tab. */
  readonly pinned?: TabId;
}

const sameIds = (a: readonly TabId[], b: readonly TabId[]) => a.length === b.length && a.every((t, i) => t === b[i]);

/**
 * The same TargetTab as useTargetTab, backed by one lane of the panel's lane store: the scope is
 * the lane's tabs, so a tab another lane takes leaves it at once. The tab group, the owner table
 * and the scope cannot drift apart. Tabs closed or replaced reach the lane through usePanelLanes.
 * Differences, all because a lane's tabs are the store's: a tab another lane owns is not added
 * (setScope leaves it out, pickTab does nothing and is no pick), and a tab another lane takes
 * leaves the scope without the lost-lock notice, which only a closed tab brings.
 */
export function useLaneTarget(lanes: PanelLanes, laneId: LaneId, opts: LaneTargetOptions = {}): TargetTab {
  const { store, changed } = lanes;
  const order = useRef<TabId[] | null>(null);
  order.current ??= store.tabsOf(laneId);
  const [ids, setIds] = useState<TabId[]>(order.current);
  const [by, setBy] = useState<'user' | 'chat'>('user');
  const [lockLost, setLockLost] = useState(false);
  const pinned = useRef(opts.pinned);
  const picks = useRef(new PickLog());
  const viewing = useViewedTab();
  const tabs = useTabInfo(ids);

  const publish = useCallback((next: TabId[]) => {
    order.current = next;
    setIds((prev) => (sameIds(prev, next) ? prev : next));
  }, []);

  useEffect(() => {
    const resync = (swap?: { from: TabId; to: TabId }) => publish(mergeOrder(order.current ?? [], store.tabsOf(laneId), swap));
    resync();
    const offLeft = store.onTabLeft((e) => {
      if (e.lane !== laneId) return;
      resync();
      if (e.reason === 'closed' && store.tabsOf(laneId).length === 0) setLockLost(true);
    });
    const offTaken = store.onTabTaken((e) => e.lane === laneId && resync());
    const offReplaced = store.onTabReplaced((e) => e.owner === laneId && resync({ from: e.oldTab, to: e.newTab }));
    return () => {
      offLeft();
      offTaken();
      offReplaced();
    };
  }, [store, laneId, publish]);

  useEffect(() => {
    const tab = pinned.current;
    if (tab == null || store.tabsOf(laneId).length > 0) return;
    if (setLaneScope(store, laneId, [tab]).changed) changed();
  }, [store, laneId, changed]);

  const setScope = useCallback(
    (next: number[], who?: 'user' | 'chat') => {
      setLockLost(false);
      const result = setLaneScope(store, laneId, next);
      publish(result.kept);
      if (who) setBy(who);
      if (result.changed) changed();
    },
    [store, laneId, publish, changed],
  );

  const currentIds = useCallback(() => [...(order.current ?? [])], []);
  const dropFromScope = useCallback(
    (drop: readonly number[]) => {
      if (!dropLaneTabs(store, laneId, drop)) return;
      setLockLost(false);
      changed();
    },
    [store, laneId, changed],
  );
  const pickTab = useCallback(
    (id: number) => {
      if (!addLaneTab(store, laneId, id)) return;
      picks.current.record(id);
      setLockLost(false);
      setBy('user');
      changed();
    },
    [store, laneId, changed],
  );
  const takePicks = useCallback(() => picks.current.take(order.current ?? []), []);

  const scope = ids.map((id) => tabs.get(id)).filter((t): t is chrome.tabs.Tab => !!t);
  const tab = by === 'user' && ids.length ? (tabs.get(ids[0]) ?? null) : viewing;
  return { tab, viewing, scope, scopeIds: ids, scopeBy: by, setScope, currentIds, dropFromScope, pickTab, takePicks, lockLost };
}
