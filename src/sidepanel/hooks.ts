import { activityEntries, onActivityChange, paintedTabs, setActivityOptions, type ActivityEntry } from '../lib/activity/activity';
import { connectionWorker } from '../lib/activity/brand';
import { isLocalUrl } from '../lib/providers/util';
import { activeProvider, activityOptionsOf, type Settings } from '../lib/settings';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { searchTabs } from '../lib/web/tab';
import { debuggerManager } from '../lib/browser/debugger';
import { loadFolders, type FolderSource } from '../lib/files/store';
import {
  AgentTabTracker,
  backgroundGroupLabel,
  type AgentTabSnapshot,
  type BackgroundGroupStatus,
  type CleanupResult,
} from '../lib/browser/agent-tabs';
import { GROUP_TITLE, ScopeGroup } from '../lib/browser/tabgroup';
import { liveLaneTabs, scopeEdit } from '../lib/bridge/lane-tabs';
import type { PanelLanes } from './lanes';

/** The chat's tabs and every live lane's, once each. */
function combinedTabs(chat: readonly number[], lanes: readonly number[]): number[] {
  return [...new Set([...chat, ...lanes])];
}

/** A new combined list for the chat and the lanes: each keeps what is still there, swapped tabs under their new id. */
function applyCombined(target: TargetTab, lanes: PanelLanes | undefined, before: readonly number[], after: number[]) {
  const { removed, replaced } = scopeEdit(before, after);
  const swap = new Map(replaced);
  target.setScope(target.scopeIds.filter((id) => !removed.includes(id)).map((id) => swap.get(id) ?? id));
  lanes?.edit(before, after);
}

export interface TargetTab {
  /** The tab the other panels (translate, network, automation) act on: the first tab the user picked, else the one they are viewing. */
  tab: chrome.tabs.Tab | null;
  /** The active tab of this panel's window. */
  viewing: chrome.tabs.Tab | null;
  /** The tabs the chat may use, in order. Empty until the user picks tabs or a chat starts. */
  scope: chrome.tabs.Tab[];
  scopeIds: number[];
  /** Who chose the scope: the user, or a chat that started on the viewed tab and keeps it (New chat lets go). */
  scopeBy: 'user' | 'chat';
  /** Replace the scope; `by` defaults to who chose it so far. */
  setScope: (ids: number[], by?: 'user' | 'chat') => void;
  /** Every tab of the scope was closed, so the chat follows the viewed tab again. */
  lockLost: boolean;
}

/**
 * The tabs the agent works in. Nothing is picked at first: the chat then takes the tab the user
 * is viewing when it starts and keeps it for the whole conversation, while the user goes on to
 * other tabs. The user can instead pick one or more tabs; the AI then only ever sees those.
 * `?tabId=N` starts with that tab picked (tests, panel opened as a page).
 */
export function useTargetTab(): TargetTab {
  const [ids, setIds] = useState<number[]>(() => {
    const pinned = new URLSearchParams(location.search).get('tabId');
    return pinned ? [Number(pinned)] : [];
  });
  const [by, setBy] = useState<'user' | 'chat'>('user');
  const [viewing, setViewing] = useState<chrome.tabs.Tab | null>(null);
  const [tabs, setTabs] = useState<Map<number, chrome.tabs.Tab>>(new Map());
  const [lockLost, setLockLost] = useState(false);
  const idsRef = useRef(ids);
  idsRef.current = ids;
  const key = ids.join(',');

  // The viewed tab.
  useEffect(() => {
    let windowId: number | undefined;
    let live = true;
    let seq = 0;
    const refresh = async () => {
      const my = ++seq;
      if (windowId == null) windowId = (await chrome.windows.getCurrent()).id;
      const [t] = await chrome.tabs.query({ active: true, windowId });
      // A slower, older lookup must not overwrite a newer one.
      if (live && my === seq) setViewing(t ?? null);
    };
    refresh();
    const onUpdated = (_id: number, info: { status?: string; title?: string; url?: string }) => {
      if (info.status || info.title || info.url) refresh();
    };
    chrome.tabs.onActivated.addListener(refresh);
    chrome.tabs.onUpdated.addListener(onUpdated);
    return () => {
      live = false;
      chrome.tabs.onActivated.removeListener(refresh);
      chrome.tabs.onUpdated.removeListener(onUpdated);
    };
  }, []);

  // The scope's tabs, kept up to date; closed tabs leave it, replaced tabs keep their place.
  useEffect(() => {
    let live = true;
    let seq = 0;
    const refresh = async () => {
      const my = ++seq;
      const found = await Promise.all(idsRef.current.map((id) => chrome.tabs.get(id).catch(() => undefined)));
      if (!live || my !== seq) return;
      setTabs(new Map(found.filter((t): t is chrome.tabs.Tab => !!t?.id).map((t) => [t.id!, t])));
    };
    refresh();
    const onUpdated = (id: number, info: { status?: string; title?: string; url?: string }) => {
      if ((info.status || info.title || info.url) && idsRef.current.includes(id)) refresh();
    };
    const onRemoved = (id: number) => {
      if (!idsRef.current.includes(id)) return;
      const rest = idsRef.current.filter((x) => x !== id);
      setIds(rest);
      if (!rest.length) setLockLost(true);
    };
    const onReplaced = (added: number, removed: number) => {
      if (idsRef.current.includes(removed)) setIds(idsRef.current.map((x) => (x === removed ? added : x)));
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    chrome.tabs.onReplaced.addListener(onReplaced);
    return () => {
      live = false;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      chrome.tabs.onReplaced.removeListener(onReplaced);
    };
  }, [key]);

  const setScope = useCallback((next: number[], who?: 'user' | 'chat') => {
    setLockLost(false);
    const unique = [...new Set(next)];
    idsRef.current = unique;
    setIds(unique);
    if (who) setBy(who);
  }, []);

  const scope = ids.map((id) => tabs.get(id)).filter((t): t is chrome.tabs.Tab => !!t);
  const tab = by === 'user' && ids.length ? (tabs.get(ids[0]) ?? null) : viewing;
  return { tab, viewing, scope, scopeIds: ids, scopeBy: by, setScope, lockLost };
}

/** This panel's tab group; one per panel, so the close handler can report it. */
let panelGroup: ScopeGroup | null = null;
const groupListeners = new Set<() => void>();

export interface AgentTabsController extends AgentTabSnapshot {
  register: (tabId: number) => void;
  touch: (tabId: number) => void;
  unregister: (tabId: number) => void;
  replace: (oldId: number, newId: number) => void;
  setRunning: (running: boolean) => void;
  onRemoved: (fn: (tabId: number) => void) => () => void;
  onReplaced: (fn: (oldId: number, newId: number) => void) => () => void;
  cleanup: () => Promise<CleanupResult>;
  /** The tracker's numbers now (the snapshot above can be a render behind). */
  current: () => AgentTabSnapshot;
}

/**
 * Tracks agent-opened (closable) tabs in the current session, discards idle ones after 5 minutes
 * while not running, and provides batch cleanup (never closing the last remaining tab).
 */
export function useAgentTabs(target: TargetTab, lanes?: PanelLanes): AgentTabsController {
  const targetRef = useRef(target);
  targetRef.current = target;
  const lanesRef = useRef(lanes);
  lanesRef.current = lanes;
  // The tabs the agents work in: the chat's and the MCP sessions' lanes'.
  const scopeIds = () => combinedTabs(targetRef.current.scopeIds, lanesRef.current ? liveLaneTabs(lanesRef.current.store) : []);
  const removedListeners = useRef(new Set<(tabId: number) => void>());
  const replacedListeners = useRef(new Set<(oldId: number, newId: number) => void>());
  const trackerRef = useRef<AgentTabTracker | null>(null);
  if (!trackerRef.current) {
    trackerRef.current = new AgentTabTracker({
      getScopeIds: scopeIds,
      setScopeIds: (ids) => applyCombined(targetRef.current, lanesRef.current, scopeIds(), ids),
      onBeforeDiscard: (id) => debuggerManager.detach(id),
      onTabRemoved: (id) => {
        for (const fn of removedListeners.current) fn(id);
      },
      onTabReplaced: (oldId, newId) => {
        for (const fn of replacedListeners.current) fn(oldId, newId);
      },
    });
  }
  const tracker = trackerRef.current;
  const [snap, setSnap] = useState<AgentTabSnapshot>(() => tracker.getSnapshot());

  useEffect(() => {
    const off = tracker.subscribe(setSnap);
    const onRemoved = (tabId: number) => tracker.handleTabRemoved(tabId);
    const onReplaced = (added: number, removed: number) => tracker.handleTabReplaced(added, removed);
    const onUpdated = (tabId: number, info: { discarded?: boolean }) => {
      if (info.discarded !== undefined) tracker.handleTabUpdated(tabId, info);
    };
    const onActivated = (info: { tabId: number }) => tracker.handleTabActivated(info.tabId);
    chrome.tabs?.onRemoved.addListener(onRemoved);
    chrome.tabs?.onReplaced.addListener(onReplaced);
    chrome.tabs?.onUpdated.addListener(onUpdated);
    chrome.tabs?.onActivated.addListener(onActivated);
    return () => {
      off();
      chrome.tabs?.onRemoved.removeListener(onRemoved);
      chrome.tabs?.onReplaced.removeListener(onReplaced);
      chrome.tabs?.onUpdated.removeListener(onUpdated);
      chrome.tabs?.onActivated.removeListener(onActivated);
    };
  }, [tracker]);

  useEffect(() => {
    return () => {
      tracker.dispose();
      trackerRef.current = null;
    };
  }, [tracker]);

  const actions = useMemo(
    () => ({
      register: (tabId: number) => tracker.register(tabId),
      touch: (tabId: number) => tracker.touch(tabId),
      unregister: (tabId: number) => tracker.unregister(tabId),
      replace: (oldId: number, newId: number) => tracker.handleTabReplaced(newId, oldId),
      setRunning: (running: boolean) => tracker.setRunning(running),
      onRemoved: (fn: (tabId: number) => void) => {
        removedListeners.current.add(fn);
        return () => {
          removedListeners.current.delete(fn);
        };
      },
      onReplaced: (fn: (oldId: number, newId: number) => void) => {
        replacedListeners.current.add(fn);
        return () => {
          replacedListeners.current.delete(fn);
        };
      },
      cleanup: () => tracker.cleanup(),
      current: () => tracker.getSnapshot(),
    }),
    [tracker],
  );

  return useMemo(() => ({ ...snap, ...actions }), [snap, actions]);
}

/**
 * Shows the chat's tabs as a "🤖 Pilot" tab group and takes tabs the user drags in or out of
 * it into the chat's tabs (Settings → agent, on by default).
 */
export function useScopeGroup(
  target: TargetTab,
  enabled: boolean,
  collapsed = false,
  onTabLeftScope?: (tabId: number) => void,
  laneTabs: readonly number[] = [],
): { collapseDeferred: boolean } {
  const targetRef = useRef(target);
  targetRef.current = target;
  const onLeaveRef = useRef(onTabLeftScope);
  onLeaveRef.current = onTabLeftScope;
  const group = useRef<ScopeGroup | null>(null);
  if (!group.current) {
    group.current = new ScopeGroup({
      onJoin: (id) => {
        const t = targetRef.current;
        if (!t.scopeIds.includes(id)) t.setScope([...t.scopeIds, id], 'user');
      },
      onLeave: (id) => {
        const t = targetRef.current;
        if (t.scopeIds.includes(id)) t.setScope(t.scopeIds.filter((x) => x !== id), 'user');
        onLeaveRef.current?.(id);
      },
    });
    panelGroup = group.current;
  }
  const [collapseDeferred, setCollapseDeferred] = useState(false);

  useEffect(() => {
    const g = group.current!;
    const off = g.onChange(() => {
      setCollapseDeferred(g.isCollapseDeferred());
      groupListeners.forEach((f) => f());
    });
    const onUpdated = (id: number, info: { groupId?: number }) => g.handleUpdated(id, info);
    const onRemoved = (group: { id: number }) => g.handleGroupRemoved(group.id);
    const onAttached = (id: number) => g.handleAttached(id);
    const onActivated = (info: { tabId: number; windowId: number }) => void g.handleActivated(info.tabId, info.windowId);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onAttached.addListener(onAttached);
    chrome.tabs.onActivated.addListener(onActivated);
    chrome.tabGroups?.onRemoved.addListener(onRemoved);
    return () => {
      off();
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onAttached.removeListener(onAttached);
      chrome.tabs.onActivated.removeListener(onActivated);
      chrome.tabGroups?.onRemoved.removeListener(onRemoved);
    };
  }, []);

  // One group still (per-lane groups come later), showing the chat's tabs and every live lane's.
  const shown = combinedTabs(target.scopeIds, laneTabs);
  const key = shown.join(',');
  useEffect(() => {
    if (!chrome.tabGroups) return;
    if (enabled) void group.current!.sync(shown);
    else void group.current!.stop();
  }, [key, enabled]);

  useEffect(() => {
    if (!chrome.tabGroups) return;
    void group.current!.setCollapsed(enabled && collapsed);
  }, [enabled, collapsed]);

  return { collapseDeferred };
}

/** All open tabs, the panel's own window first, kept up to date. */
export function useTabList() {
  const [tabs, setTabs] = useState<chrome.tabs.Tab[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    let windowId: number | undefined;
    const load = () => {
      clearTimeout(timer.current);
      timer.current = setTimeout(async () => {
        if (windowId == null) windowId = (await chrome.windows.getCurrent()).id;
        const all = await chrome.tabs.query({});
        const own = `chrome-extension://${chrome.runtime.id}/`;
        setTabs(
          all
            .filter((t) => !t.url?.startsWith(own))
            .sort((a, b) => Number(b.windowId === windowId) - Number(a.windowId === windowId) || a.windowId - b.windowId || a.index - b.index),
        );
      }, 100);
    };
    load();
    const events = [chrome.tabs.onCreated, chrome.tabs.onRemoved, chrome.tabs.onUpdated, chrome.tabs.onActivated, chrome.tabs.onMoved, chrome.tabs.onAttached] as const;
    for (const e of events) e.addListener(load as never);
    return () => {
      clearTimeout(timer.current);
      for (const e of events) e.removeListener(load as never);
    };
  }, []);
  return tabs;
}

export function useFolders(): [FolderSource[], () => Promise<void>] {
  const [folders, setFolders] = useState<FolderSource[]>([]);
  const reload = useCallback(async () => setFolders(await loadFolders()), []);
  useEffect(() => {
    reload();
  }, [reload]);
  return [folders, reload];
}

export function useDebuggerAttached(tabId?: number) {
  const [, force] = useState(0);
  useEffect(() => {
    const off = debuggerManager.onDetach(() => force((n) => n + 1));
    const timer = setInterval(() => force((n) => n + 1), 1000);
    return () => {
      off();
      clearInterval(timer);
    };
  }, []);
  return tabId != null && debuggerManager.isAttached(tabId);
}

/**
 * Detach the debugger when the panel closes so Chrome's banner goes away.
 * The background worker does the detaching (see background.ts): we keep a port
 * open to it and report which tabs are attached.
 */
export function useDetachOnClose() {
  useEffect(() => {
    let port: chrome.runtime.Port | null = null;
    let closed = false;
    const report = () => port?.postMessage({ attached: debuggerManager.attachedTabs(), searchTabs: searchTabs.list(), groups: panelGroup?.list() ?? [], painted: paintedTabs() });
    const connect = () => {
      port = chrome.runtime.connect({ name: 'sidepanel' });
      // The worker is stopped when idle, which drops the port; reconnect so it
      // still knows our tabs.
      port.onDisconnect.addListener(() => {
        port = null;
        if (!closed) setTimeout(connect, 50);
      });
      report();
    };
    connect();
    const off = debuggerManager.onChange(report);
    const offSearch = searchTabs.onChange(report);
    groupListeners.add(report);
    const offActivity = onActivityChange(report);
    const onHide = () => {
      debuggerManager.detachAll(); // best effort; the worker covers the rest
    };
    window.addEventListener('pagehide', onHide);
    return () => {
      closed = true;
      off();
      offSearch();
      groupListeners.delete(report);
      offActivity();
      port?.disconnect();
      window.removeEventListener('pagehide', onHide);
    };
  }, []);
}

/** The work the chat and MCP clients are doing now, kept up to date. */
export function useActivity(): ActivityEntry[] {
  const [list, setList] = useState<ActivityEntry[]>(activityEntries);
  useEffect(() => onActivityChange(() => setList(activityEntries())), []);
  return list;
}

/**
 * The indicator settings take effect, and the chat's tab group says who works and what it does:
 * "Claude Code · 클릭 중" while a call runs, the chat's model name otherwise.
 * In terminal background mode (`backgroundStatus != null`), displays static state labels
 * ("🤖 Pilot ●" / "!" / "✓") and updates chrome.tabGroups only on actual transitions.
 */
export function useActivityDisplay(
  settings: Settings | null,
  work: ActivityEntry[],
  backgroundStatus?: BackgroundGroupStatus | null,
) {
  useEffect(() => {
    if (settings) setActivityOptions(activityOptionsOf(settings));
  }, [settings]);
  const provider = settings ? activeProvider(settings) : undefined;
  const now = work[work.length - 1];
  const idle = provider ? connectionWorker(provider, isLocalUrl) : undefined;
  const bg = backgroundStatus ? backgroundGroupLabel(backgroundStatus) : null;
  const title = bg ? bg.title : now ? `${now.who} · ${now.verb}` : (idle?.who ?? GROUP_TITLE);
  const color = bg ? bg.color : (now ?? idle)?.brand.group;
  useEffect(() => {
    if (color) panelGroup?.setLabel(title, color);
  }, [title, color]);
}
