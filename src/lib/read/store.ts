/**
 * What the read tools keep per tab and client until the next navigation: the text load_all collected and
 * list_images' id → URL table. Kept on the extension side; the page cannot read or change it.
 */
import { forgetCaptures } from '../files/captures';
import type { ImageItem } from './images';

/**
 * Which document and route the state belongs to: the random mark left in the document (see
 * scrollStep), which a new document does not have, and the address it was kept at. load_all keeps
 * the address it ended on, so a feed that changes it with pushState while load_all scrolls is still
 * the same page; a single-page app that moves to another route (same document) is not.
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

/**
 * Who the state belongs to: each MCP client ("mcp:<session>") keeps its own, so two clients on one
 * tab never read each other's collected text or image ids. No id is the side panel's chat (and any
 * caller that names none), which keeps the behaviour from before clients were told apart.
 */
export type ReadClient = string | undefined;

/** Entries (client and tab) remembered at most; the oldest is forgotten first. */
const MAX_ENTRIES = 60;
/** Tabs remembered per client at most: one busy client forgets its own oldest, not another client's. */
const MAX_PER_CLIENT = 12;

interface Entry {
  tabId: number;
  client: ReadClient;
  state: TabReadState;
}

let states = new Map<string, Entry>();
/** Clients that disconnected: a call of theirs still finishing must not store state again. Ids are not reused. */
let ended = new Set<string>();
const MAX_ENDED = 500;

const keyOf = (tabId: number, client: ReadClient) => `${client ?? ''}\u0000${tabId}`;

function put(tabId: number, client: ReadClient, state: TabReadState): void {
  if (client !== undefined && ended.has(client)) return;
  const key = keyOf(tabId, client);
  const next = new Map(states);
  next.delete(key);
  next.set(key, { tabId, client, state });
  const own = [...next].filter(([, e]) => e.client === client).map(([k]) => k);
  for (const k of own.slice(0, Math.max(0, own.length - MAX_PER_CLIENT))) next.delete(k);
  while (next.size > MAX_ENTRIES) next.delete(next.keys().next().value!);
  states = next;
}

function dropWhere(pred: (e: Entry) => boolean): void {
  if (![...states.values()].some(pred)) return;
  states = new Map([...states].filter(([, e]) => !pred(e)));
}

/** The state of this tab for this client, when it was recorded on the same document and route. */
function samePage(tabId: number, client: ReadClient, mark: PageMark): TabReadState | undefined {
  const s = states.get(keyOf(tabId, client))?.state;
  return s && s.mark.token === mark.token && routeOf(s.mark.url) === routeOf(mark.url) ? s : undefined;
}

export function rememberCollected(tabId: number, mark: PageMark, collected: string, client?: ReadClient): void {
  put(tabId, client, { ...samePage(tabId, client, mark), mark, collected });
}

export function rememberImages(tabId: number, mark: PageMark, images: readonly ImageItem[], client?: ReadClient): void {
  put(tabId, client, { ...samePage(tabId, client, mark), mark, images });
}

/** Forgets what every client kept for this tab (closed). */
export function forgetTab(tabId: number): void {
  dropWhere((e) => e.tabId === tabId);
}

/** Forgets what this client kept on every tab (it disconnected). */
export function forgetClient(client: string): void {
  dropWhere((e) => e.client === client);
  forgetCaptures(client);
}

/** Forgets what this client kept and stops keeping anything for it: it disconnected for good. */
export function endClient(client: string): void {
  forgetClient(client);
  ended = new Set([...ended, client].slice(-MAX_ENDED));
}

/** Forgets the entry only if it still holds the document compared: a load_all that finished meanwhile keeps its text. */
function forgetEntry(tabId: number, client: ReadClient, token: string): void {
  dropWhere((e) => e.tabId === tabId && e.client === client && e.state.mark.token === token);
}

// A closed tab's text is not kept until it would be evicted.
if (typeof chrome !== 'undefined') chrome.tabs?.onRemoved?.addListener((tabId) => forgetTab(tabId));

export function hasReadState(tabId: number, client?: ReadClient): boolean {
  return states.has(keyOf(tabId, client));
}

/** What the page reports about itself now; reading it may fail (tab closed, page not scriptable). */
export interface CurrentPage {
  tabId: number;
  readToken(): Promise<string>;
  /** The tab's address now (it follows pushState). */
  tab?(): Promise<{ url?: string }>;
}

/**
 * The route an address names: without a plain #fragment (a jump within the page), with a hash
 * route (#/inbox, #!/inbox), which single-page apps use as their address.
 */
export function routeOf(url: string): string {
  try {
    const u = new URL(url);
    const hash = /^#[/!]/.test(u.hash) ? u.hash : '';
    return `${u.origin}${u.pathname}${u.search}${hash}`;
  } catch {
    return url;
  }
}

/** Whether the tab still shows the route the state was kept at; an address that cannot be read does not count against it. */
async function sameRoute(page: CurrentPage, mark: PageMark): Promise<boolean> {
  const url = page.tab ? (await page.tab()).url : undefined;
  return !url || !mark.url || routeOf(url) === routeOf(mark.url);
}

/**
 * The client's state for the tab if the tab still shows the document and route it was recorded on.
 * A navigation, a reload or a single-page app's move to another route drops it.
 */
export async function currentReadState(page: CurrentPage, client?: ReadClient): Promise<TabReadState | undefined> {
  const s = states.get(keyOf(page.tabId, client))?.state;
  if (!s) return undefined;
  try {
    if ((await page.readToken()) === s.mark.token && (await sameRoute(page, s.mark))) return s;
  } catch {
    // The page can no longer be read: whatever was kept is of no use.
  }
  forgetEntry(page.tabId, client, s.mark.token);
  return undefined;
}
