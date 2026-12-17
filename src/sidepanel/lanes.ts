import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LaneStore, type TabId } from '../lib/lane';
import { liveLaneTabs, scopeEdit } from '../lib/bridge/lane-tabs';

/** The panel's one lane store (workspaces §3), with the tabs of every live lane for the tab group. */
export interface PanelLanes {
  readonly store: LaneStore;
  /** Every live lane's tabs, as of the last change. */
  readonly tabs: readonly TabId[];
  /** Call after changing the store, so the tab group and the panel follow. */
  changed: () => void;
  /** The user took the tab out of the group: its lane lets go of it. */
  leave: (tab: TabId) => void;
  /**
   * Applies a change of the combined tab list (the chat's and the lanes') to the lanes: a tab
   * missing from `after` is released, a tab swapped for a new id keeps its owner and alias.
   */
  edit: (before: readonly TabId[], after: readonly TabId[]) => void;
}

/** Holds the lane store for the panel's lifetime and keeps it in step with closed and swapped tabs. */
export function usePanelLanes(): PanelLanes {
  const store = useRef<LaneStore | null>(null);
  store.current ??= new LaneStore();
  const lanes = store.current;
  const [tabs, setTabs] = useState<readonly TabId[]>([]);
  const changed = useCallback(() => {
    const next = liveLaneTabs(lanes);
    setTabs((prev) => (prev.join(',') === next.join(',') ? prev : next));
  }, [lanes]);

  useEffect(() => {
    const onRemoved = (tab: number) => {
      if (lanes.ownerOf(tab) === undefined) return;
      lanes.tabClosed(tab);
      changed();
    };
    const onReplaced = (added: number, removed: number) => {
      if (lanes.ownerOf(removed) === undefined) return;
      lanes.tabReplaced(removed, added);
      changed();
    };
    chrome.tabs?.onRemoved.addListener(onRemoved);
    chrome.tabs?.onReplaced.addListener(onReplaced);
    return () => {
      chrome.tabs?.onRemoved.removeListener(onRemoved);
      chrome.tabs?.onReplaced.removeListener(onReplaced);
    };
  }, [lanes, changed]);

  const leave = useCallback(
    (tab: TabId) => {
      const owner = lanes.ownerOf(tab);
      if (owner === undefined) return;
      lanes.release(owner, tab);
      changed();
    },
    [lanes, changed],
  );

  const edit = useCallback(
    (before: readonly TabId[], after: readonly TabId[]) => {
      const { removed, replaced } = scopeEdit(before, after);
      for (const [oldTab, newTab] of replaced) if (lanes.ownerOf(oldTab) !== undefined) lanes.tabReplaced(oldTab, newTab);
      for (const tab of removed) leave(tab);
      changed();
    },
    [lanes, leave, changed],
  );

  return useMemo(() => ({ store: lanes, tabs, changed, leave, edit }), [lanes, tabs, changed, leave, edit]);
}
