import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { laneGroupBases, LaneStore, type LaneGroupBase, type LaneId, type TabId } from '../lib/lane';
import { releaseGrantsOnEnd } from '../lib/files/rights';
import { liveLaneTabs, scopeEdit } from '../lib/bridge/lane-tabs';

/** The panel's one lane store (workspaces §3), with the tabs of every live lane for the tab group. */
export interface PanelLanes {
  readonly store: LaneStore;
  /** Every live lane's tabs, as of the last change. */
  readonly tabs: readonly TabId[];
  /** What each lane's tab group shows (its tabs, whether it waits or ended), as of the last change. */
  readonly groups: readonly LaneGroupBase[];
  /** Call after changing the store, so the tab groups and the panel follow. */
  changed: () => void;
  /** The tab left the combined list of tabs: its lane lets go of it. */
  leave: (tab: TabId) => void;
  /** The user took the tab out of this lane's group: the lane lets go of it, if it is still the lane's. */
  leaveFrom: (lane: LaneId, tab: TabId) => void;
  /** The user dragged the tab into this lane's group: it is the lane's now. */
  join: (lane: LaneId, tab: TabId) => void;
  /** An ended lane's ✓ group is gone: the lane is dropped from the list. */
  forget: (lane: LaneId) => void;
  /** The lanes of the panel terminal's own CLI: their groups keep the terminal's labels (🤖 Pilot ●/!/✓). */
  readonly terminal: ReadonlySet<LaneId>;
  /** The lane belongs to the panel terminal's CLI; `session` is the helper session a call proved it came from (kept in the store). */
  markTerminal: (lane: LaneId, session?: string) => void;
  /**
   * Applies a change of the list of every live lane's tabs (the chat's lane too) to the lanes: a tab
   * missing from `after` is released, a tab swapped for a new id keeps its owner and alias.
   */
  edit: (before: readonly TabId[], after: readonly TabId[]) => void;
}

/** Holds the lane store for the panel's lifetime and keeps it in step with closed and swapped tabs. */
export function usePanelLanes(): PanelLanes {
  const store = useRef<LaneStore | null>(null);
  if (!store.current) {
    store.current = new LaneStore();
    // A lane's folder rights end with it, so the registry does not grow.
    releaseGrantsOnEnd(store.current);
  }
  const lanes = store.current;
  const [view, setView] = useState<{ tabs: readonly TabId[]; groups: readonly LaneGroupBase[]; key: string }>({ tabs: [], groups: [], key: '[[],[]]' });
  const changed = useCallback(() => {
    const groups = laneGroupBases(lanes);
    // The chat's lane has no group here (its tabs keep the chat's own group), so its tabs count apart.
    const tabs = liveLaneTabs(lanes);
    const key = JSON.stringify([groups, tabs]);
    setView((prev) => (prev.key === key ? prev : { tabs, groups, key }));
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

  const leaveFrom = useCallback(
    (lane: LaneId, tab: TabId) => {
      if (lanes.release(lane, tab)) changed();
    },
    [lanes, changed],
  );

  const join = useCallback(
    (lane: LaneId, tab: TabId) => {
      if (lanes.move(tab, lane).ok) changed();
    },
    [lanes, changed],
  );

  const [terminal, setTerminal] = useState<ReadonlySet<LaneId>>(new Set());
  const forget = useCallback(
    (lane: LaneId) => {
      if (!lanes.forget(lane)) return;
      setTerminal((prev) => (prev.has(lane) ? new Set([...prev].filter((l) => l !== lane)) : prev));
      changed();
    },
    [lanes, changed],
  );
  const markTerminal = useCallback(
    (lane: LaneId, session?: string) => {
      // The session first: the render the new terminal lane causes already knows which session it is.
      if (session) lanes.setTerminalSession(lane, session);
      setTerminal((prev) => (prev.has(lane) ? prev : new Set([...prev, lane])));
    },
    [lanes],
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

  const { tabs, groups } = view;
  return useMemo(
    () => ({ store: lanes, tabs, groups, changed, leave, leaveFrom, join, forget, terminal, markTerminal, edit }),
    [lanes, tabs, groups, changed, leave, leaveFrom, join, forget, terminal, markTerminal, edit],
  );
}
