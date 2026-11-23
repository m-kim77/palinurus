/**
 * While the agent runs on a tab, anything that tab opens in a new tab
 * (window.open, links the page opens through JS) is loaded in the agent's own
 * tab instead and the new tab is closed, so the agent keeps seeing the page it
 * works on and the user's view isn't switched. Plain target=_blank links are
 * rewritten before the click (see keepInTab); this catches the rest.
 */
const runs = new Set<number>();
let listening = false;

function listen() {
  if (listening) return;
  listening = true;
  chrome.tabs.onCreated.addListener((tab) => {
    const opener = tab.openerTabId;
    const id = tab.id;
    if (opener == null || id == null || !runs.has(opener)) return;
    const move = async (url?: string) => {
      if (!url || url === 'about:blank') return false;
      await chrome.tabs.update(opener, { url }).catch(() => {});
      await chrome.tabs.remove(id).catch(() => {});
      return true;
    };
    move(tab.pendingUrl || tab.url).then((done) => {
      if (done) return;
      // window.open('') followed by a location change: the URL arrives a moment later.
      const onUpdated = (tabId: number, info: { url?: string }) => {
        if (tabId !== id || !info.url) return;
        chrome.tabs.onUpdated.removeListener(onUpdated);
        move(info.url);
      };
      chrome.tabs.onUpdated.addListener(onUpdated);
      setTimeout(() => chrome.tabs.onUpdated.removeListener(onUpdated), 5000);
    });
  });
}

export const newTabs = {
  /** Redirect new tabs opened by this tab into it until end(). */
  begin(tabId: number) {
    listen();
    runs.add(tabId);
  },
  end(tabId: number) {
    runs.delete(tabId);
  },
};
