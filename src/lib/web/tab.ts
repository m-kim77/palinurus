// Rendering a page in a background tab, for search pages that only work with JavaScript
// (Google). The tab is not focused and is closed as soon as its HTML has been read.
import { WebError } from './fetch';

/** Search tabs open right now, so the worker can close them if the panel closes mid-search. */
const open = new Set<number>();
const listeners = new Set<() => void>();
export const searchTabs = {
  list: () => [...open],
  onChange(f: () => void) {
    listeners.add(f);
    return () => void listeners.delete(f);
  },
};
const changed = () => listeners.forEach((f) => f());

/** Returns the rendered document's HTML. Runs inside the tab (serialized: no outside references). */
function renderedHtml(): { html: string; url: string } {
  return { html: document.documentElement.outerHTML.slice(0, 5_000_000), url: location.href };
}

function waitForLoad(tabId: number, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (err?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve();
    };
    const onUpdated = (id: number, info: { status?: string }) => {
      if (id === tabId && info.status === 'complete') finish();
    };
    const onAbort = () => finish(new WebError('Cancelled.', 'aborted'));
    // The user closed it: not Google's fault, so no hold ('http' does not hold an engine).
    const onRemoved = (id: number) => id === tabId && finish(new WebError('The search tab was closed.', 'http'));
    const timer = setTimeout(() => finish(new WebError(`The page did not finish loading within ${Math.round(timeoutMs / 1000)}s.`, 'timeout')), timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    signal?.addEventListener('abort', onAbort, { once: true });
    // It may already be done.
    chrome.tabs.get(tabId).then(
      (t) => t.status === 'complete' && t.url && t.url !== 'about:blank' && finish(),
      () => finish(new WebError('The search tab was closed.', 'http')),
    );
  });
}

export async function renderInTab(url: string, opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<{ html: string; url: string }> {
  if (opts.signal?.aborted) throw new WebError('Cancelled.', 'aborted');
  const tab = await chrome.tabs.create({ url, active: false });
  if (tab.id == null) throw new WebError('Could not open a background tab.', 'network');
  open.add(tab.id);
  changed();
  try {
    await waitForLoad(tab.id, opts.timeoutMs ?? 15000, opts.signal);
    // Results are in the server-rendered HTML, but give scripts a moment to finish.
    await new Promise((r) => setTimeout(r, 300));
    const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: renderedHtml });
    const out = res?.result as { html: string; url: string } | undefined;
    if (!out?.html) throw new WebError('Could not read the search tab.', 'network');
    return out;
  } finally {
    chrome.tabs.remove(tab.id).catch(() => {});
    open.delete(tab.id);
    changed();
  }
}
