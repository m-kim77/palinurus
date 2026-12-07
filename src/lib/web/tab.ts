// Background tab search: opens a non-focused tab, extracts structured results directly
// from the rendered DOM via chrome.scripting.executeScript, and closes the tab immediately.
import type { SearchResult } from './engines';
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

export interface TabExtractResult {
  results: SearchResult[];
  blocked?: string;
  missingContainer?: boolean;
}

/**
 * Extracts Google search results directly from the live page DOM.
 * Must remain fully self-contained (no external closures) for chrome.scripting.executeScript.
 */
export function extractGoogleFromDom(): TabExtractResult {
  const clean = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
  const httpUrl = (raw: string | null | undefined): string | undefined => {
    if (!raw) return;
    try {
      const u = new URL(raw);
      return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : undefined;
    } catch {
      return;
    }
  };
  const pageUrl = location.href;
  const loc = new URL(pageUrl);
  if (
    /^\/sorry\//.test(loc.pathname) ||
    document.querySelector('#captcha-form, form[action*="/sorry/"], #recaptcha, iframe[src*="recaptcha"], iframe[src*="challenges.cloudflare.com"]')
  ) {
    return { results: [], blocked: 'Google asked to verify this is not a robot (CAPTCHA).' };
  }
  if (/^consent\./.test(loc.hostname)) {
    return { results: [], blocked: 'Google showed its cookie consent page instead of results.' };
  }

  const GOOGLE_SITE = /^(www\.)?google\.[a-z]{2,3}(\.[a-z]{2})?$/;
  const GOOGLE_SERVICE = /^(maps|images|news|translate|accounts|policies|webcache|consent)\.google\.[a-z]{2,3}(\.[a-z]{2})?$/;
  const isGoogleNavigation = (u: URL): boolean => {
    if (GOOGLE_SERVICE.test(u.hostname)) return true;
    if (!GOOGLE_SITE.test(u.hostname)) return false;
    return /^\/(|search|url|imgres|webhp|preferences|setprefs|advanced_search|maps)$/.test(u.pathname) || /^\/(sorry|maps\/(place|search|dir|@))\b/.test(u.pathname);
  };

  const out: SearchResult[] = [];
  const seen = new Set<string>();
  for (const h3 of Array.from(document.querySelectorAll('#search a h3, #rso a h3, #botstuff a h3, #main a h3'))) {
    const a = h3.closest('a');
    let href: string | undefined;
    try {
      const u = new URL(a?.getAttribute('href') ?? '', pageUrl);
      href = GOOGLE_SITE.test(u.hostname) && u.pathname === '/url' ? httpUrl(u.searchParams.get('q') ?? u.searchParams.get('url')) : httpUrl(u.href);
    } catch {
      href = undefined;
    }
    if (!a || !href || isGoogleNavigation(new URL(href)) || seen.has(href)) continue;
    seen.add(href);
    const title = clean(h3.textContent);
    const block = a.closest('div[data-hveid], div.g, div.MjjYud, div[data-rpos]') ?? a.parentElement;
    let snippet = clean(block?.querySelector('div[data-sncf], .VwiC3b, div[style*="-webkit-line-clamp"]')?.textContent);
    if (!snippet && block) snippet = clean(block.textContent).replace(title, '').trim();
    let date: string | undefined;
    const m = /^(.{6,24}?)\s+[—–]\s+(.+)$/.exec(snippet);
    if (m && /\d/.test(m[1]) && m[1].trim().split(/\s+/).length <= 5) {
      date = m[1];
      snippet = m[2];
    }
    out.push({ title, url: href, snippet: snippet.slice(0, 400), ...(date ? { date } : {}) });
  }
  if (!out.length && !document.querySelector('#search, #rso, #topstuff, #res')) {
    return { results: [], missingContainer: true };
  }
  return { results: out };
}

function waitForLoad(tabId: number, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new WebError('Cancelled.', 'aborted'));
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
    const onRemoved = (id: number) => id === tabId && finish(new WebError('The search tab was closed.', 'http'));
    const timer = setTimeout(() => finish(new WebError(`The page did not finish loading within ${Math.round(timeoutMs / 1000)}s.`, 'timeout')), timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    signal?.addEventListener('abort', onAbort, { once: true });
    chrome.tabs.get(tabId).then(
      (t) => t.status === 'complete' && t.url && t.url !== 'about:blank' && finish(),
      () => finish(new WebError('The search tab was closed.', 'http')),
    );
  });
}

export async function searchInTab(url: string, opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<SearchResult[]> {
  if (opts.signal?.aborted) throw new WebError('Cancelled.', 'aborted');
  const tab = await chrome.tabs.create({ url, active: false });
  if (tab.id == null) throw new WebError('Could not open a background tab.', 'network');
  open.add(tab.id);
  changed();
  try {
    await waitForLoad(tab.id, opts.timeoutMs ?? 15000, opts.signal);
    await new Promise<void>((resolve, reject) => {
      if (opts.signal?.aborted) return reject(new WebError('Cancelled.', 'aborted'));
      const timer = setTimeout(() => {
        opts.signal?.removeEventListener('abort', onAbort);
        resolve();
      }, 300);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new WebError('Cancelled.', 'aborted'));
      };
      opts.signal?.addEventListener('abort', onAbort, { once: true });
    });
    const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: extractGoogleFromDom });
    const out = res?.result as TabExtractResult | undefined;
    if (!out) throw new WebError('Could not read results from the search tab.', 'network');
    if (out.blocked) throw new WebError(out.blocked, 'blocked');
    if (out.missingContainer) throw new WebError('Google returned a page without results.', 'blocked');
    return out.results;
  } finally {
    chrome.tabs.remove(tab.id).catch(() => {});
    open.delete(tab.id);
    changed();
  }
}
