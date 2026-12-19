import { useEffect, useState } from 'react';

type TabUpdate = { status?: string; title?: string; url?: string };

/** The active tab of this panel's window, kept up to date. */
export function useViewedTab(): chrome.tabs.Tab | null {
  const [viewing, setViewing] = useState<chrome.tabs.Tab | null>(null);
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
    const onUpdated = (_id: number, info: TabUpdate) => {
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
  return viewing;
}

/** What Chrome knows of each of these tabs (title, url), kept up to date; a tab that is gone is left out. */
export function useTabInfo(ids: readonly number[]): Map<number, chrome.tabs.Tab> {
  const [tabs, setTabs] = useState<Map<number, chrome.tabs.Tab>>(new Map());
  const key = ids.join(',');
  useEffect(() => {
    let live = true;
    let seq = 0;
    const refresh = async () => {
      const my = ++seq;
      const found = await Promise.all(ids.map((id) => chrome.tabs.get(id).catch(() => undefined)));
      if (!live || my !== seq) return;
      setTabs(new Map(found.filter((t): t is chrome.tabs.Tab => !!t?.id).map((t) => [t.id!, t])));
    };
    refresh();
    const onUpdated = (id: number, info: TabUpdate) => {
      if ((info.status || info.title || info.url) && ids.includes(id)) refresh();
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    return () => {
      live = false;
      chrome.tabs.onUpdated.removeListener(onUpdated);
    };
    // The ids are summed up by `key`: a new array with the same ids needs no new lookup.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return tabs;
}
