import { useCallback, useEffect, useState } from 'react';
import { debuggerManager } from '../lib/browser/debugger';
import { loadFolders, type FolderSource } from '../lib/files/store';

/**
 * The tab the agent acts on: the active tab of the window this side panel
 * belongs to. `?tabId=N` pins it (used by tests and when opened as a page).
 */
export function useTargetTab() {
  const [tab, setTab] = useState<chrome.tabs.Tab | null>(null);
  useEffect(() => {
    const pinned = new URLSearchParams(location.search).get('tabId');
    let windowId: number | undefined;
    const refresh = async () => {
      if (pinned) {
        setTab(await chrome.tabs.get(Number(pinned)).catch(() => null));
        return;
      }
      if (windowId == null) windowId = (await chrome.windows.getCurrent()).id;
      const [t] = await chrome.tabs.query({ active: true, windowId });
      setTab(t ?? null);
    };
    refresh();
    const onActivated = () => refresh();
    const onUpdated = (_id: number, info: { status?: string; title?: string; url?: string }) => {
      if (info.status || info.title || info.url) refresh();
    };
    chrome.tabs.onActivated.addListener(onActivated);
    chrome.tabs.onUpdated.addListener(onUpdated);
    return () => {
      chrome.tabs.onActivated.removeListener(onActivated);
      chrome.tabs.onUpdated.removeListener(onUpdated);
    };
  }, []);
  return tab;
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

/** Detach the debugger when the panel closes so Chrome's banner goes away. */
export function useDetachOnClose() {
  useEffect(() => {
    const onHide = () => {
      debuggerManager.detachAll();
    };
    window.addEventListener('pagehide', onHide);
    return () => window.removeEventListener('pagehide', onHide);
  }, []);
}
