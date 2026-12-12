/**
 * What the read tools keep per tab until the next navigation: the text load_all collected and
 * list_images' id → URL table. Kept on the extension side; the page cannot read or change it.
 */
import type { ImageItem } from './images';

/**
 * Which document the state belongs to: the random mark left in it (see scrollStep), which a new
 * document does not have. The address is kept for messages only: a feed that changes it with
 * pushState while you scroll is still the same page.
 */
export interface PageMark {
  url: string;
  token: string;
}

export interface TabReadState {
  mark: PageMark;
  collected?: string;
  images?: readonly ImageItem[];
}

/** Tabs remembered at most; the oldest is forgotten first. */
const MAX_TABS = 20;

let states = new Map<number, TabReadState>();

function put(tabId: number, state: TabReadState): void {
  const next = new Map(states);
  next.delete(tabId);
  next.set(tabId, state);
  while (next.size > MAX_TABS) next.delete(next.keys().next().value!);
  states = next;
}

/** The state of this tab, when it was recorded on the same document. */
function sameDocument(tabId: number, mark: PageMark): TabReadState | undefined {
  const s = states.get(tabId);
  return s && s.mark.token === mark.token ? s : undefined;
}

export function rememberCollected(tabId: number, mark: PageMark, collected: string): void {
  put(tabId, { ...sameDocument(tabId, mark), mark, collected });
}

export function rememberImages(tabId: number, mark: PageMark, images: readonly ImageItem[]): void {
  put(tabId, { ...sameDocument(tabId, mark), mark, images });
}

export function forgetTab(tabId: number): void {
  if (!states.has(tabId)) return;
  const next = new Map(states);
  next.delete(tabId);
  states = next;
}

// A closed tab's text is not kept until it would be evicted.
if (typeof chrome !== 'undefined') chrome.tabs?.onRemoved?.addListener((tabId) => forgetTab(tabId));

export function hasReadState(tabId: number): boolean {
  return states.has(tabId);
}

/** What the page reports about itself now; reading it may fail (tab closed, page not scriptable). */
export interface CurrentPage {
  tabId: number;
  readToken(): Promise<string>;
}

/**
 * The tab's state if the tab still shows the document it was recorded on. A navigation or a
 * reload drops it.
 */
export async function currentReadState(page: CurrentPage): Promise<TabReadState | undefined> {
  const s = states.get(page.tabId);
  if (!s) return undefined;
  try {
    if ((await page.readToken()) === s.mark.token) return s;
  } catch {
    // The page can no longer be read: whatever was kept is of no use.
  }
  forgetTab(page.tabId);
  return undefined;
}
