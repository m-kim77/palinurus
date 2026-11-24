import { useCallback, useEffect, useRef, useState } from 'react';
import { searchTabs } from '../lib/web/tab';
import { debuggerManager } from '../lib/browser/debugger';
import { loadFolders, type FolderSource } from '../lib/files/store';

export interface TargetTab {
  /** The tab the agent reads and acts on. */
  tab: chrome.tabs.Tab | null;
  /** The tab the user picked, or null to follow the tab they are viewing. */
  lockedId: number | null;
  setLocked: (tabId: number | null) => void;
  /** The picked tab was closed, so we went back to following. */
  lockLost: boolean;
}

/**
 * The tab the agent acts on. By default it follows the active tab of the
 * window this side panel belongs to; the user can instead pick one tab, and
 * then the agent only ever sees that tab while they use others.
 * `?tabId=N` starts with that tab picked (tests, panel opened as a page).
 */
export function useTargetTab(): TargetTab {
  const [tab, setTab] = useState<chrome.tabs.Tab | null>(null);
  const [lockedId, setLockedId] = useState<number | null>(() => {
    const pinned = new URLSearchParams(location.search).get('tabId');
    return pinned ? Number(pinned) : null;
  });
  const [lockLost, setLockLost] = useState(false);

  useEffect(() => {
    let windowId: number | undefined;
    let live = true;
    let seq = 0;
    const refresh = async () => {
      const my = ++seq;
      let t: chrome.tabs.Tab | undefined;
      if (lockedId != null) {
        t = await chrome.tabs.get(lockedId).catch(() => undefined);
      } else {
        if (windowId == null) windowId = (await chrome.windows.getCurrent()).id;
        [t] = await chrome.tabs.query({ active: true, windowId });
      }
      // A slower, older lookup must not overwrite a newer one.
      if (live && my === seq) setTab(t ?? null);
    };
    refresh();
    const onActivated = () => {
      if (lockedId == null) refresh();
    };
    const onUpdated = (id: number, info: { status?: string; title?: string; url?: string }) => {
      if ((info.status || info.title || info.url) && (lockedId == null || id === lockedId)) refresh();
    };
    const onRemoved = (id: number) => {
      if (id !== lockedId) return;
      setLockedId(null);
      setLockLost(true);
    };
    chrome.tabs.onActivated.addListener(onActivated);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    return () => {
      live = false;
      chrome.tabs.onActivated.removeListener(onActivated);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
    };
  }, [lockedId]);

  const setLocked = useCallback((id: number | null) => {
    setLockLost(false);
    setLockedId(id);
  }, []);
  return { tab, lockedId, setLocked, lockLost };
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
    const report = () => port?.postMessage({ attached: debuggerManager.attachedTabs(), searchTabs: searchTabs.list() });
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
    const onHide = () => {
      debuggerManager.detachAll(); // best effort; the worker covers the rest
    };
    window.addEventListener('pagehide', onHide);
    return () => {
      closed = true;
      off();
      offSearch();
      port?.disconnect();
      window.removeEventListener('pagehide', onHide);
    };
  }, []);
}
