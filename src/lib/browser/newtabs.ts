/**
 * Tabs and windows a page opens (window.open, target=_blank links, popups) while the AI works on
 * it. A chat or MCP call keeps them: they open in the background, so the tab the user is looking
 * at stays in front, and join the chat's tabs (see TabScope). An automation run has only its one
 * tab, so there anything the tab opens is loaded in that tab instead and the new tab is closed;
 * plain target=_blank links are rewritten before the click there (see keepInTab), and this
 * catches the rest.
 *
 * Which tab opened a new one comes from the debugger's Page.windowOpen: Chrome's openerTabId
 * names the window's active tab when the opener is a background tab, so it is only a fallback.
 */
import { debuggerManager } from './debugger';
import { noteOwnSwitch } from './own-switches';

type OnOpened = (tabId: number) => void;
/**
 * A watched tab: with a callback the new tab is handed to it, without one it is folded back.
 * `ownOpener`: a new tab is its only when Chrome names it as the opener (an MCP lane must never
 * adopt a tab another tab opened), not by elimination.
 */
interface Run {
  readonly keep: OnOpened | null;
  readonly ownOpener: boolean;
  /** Whose run it is (a tab scope): runs of different owners work at once and must never be told apart by elimination. */
  readonly owner: unknown;
}
/** The runs watching each tab, oldest first: scopes that overlap on a tab each end only their own. The newest decides. */
const runs = new Map<number, Run[]>();
const runOf = (tabId: number) => runs.get(tabId)?.at(-1);
const ownOpener = (tabId: number) => runOf(tabId)?.ownOpener === true;
/** Whether every watched tab belongs to one owner: only then may a new tab be paired by elimination (workspaces §4.1). */
const soleOwner = () => new Set([...runs.values()].flatMap((rs) => rs.map((r) => r.owner))).size <= 1;
/** How long a Page.windowOpen and the new tab wait to be paired. */
const PAIR_MS = 3000;
/** A new tab no Page.windowOpen named is paired by elimination or openerTabId after this. */
const FALLBACK_MS = 400;
/** Page.windowOpen of watched tabs not yet paired with the tab it created. */
let opens: { opener: number; url: string; at: number }[] = [];
/** New tabs not yet paired with an opener. */
let created: { tab: chrome.tabs.Tab; at: number }[] = [];
/** Per window, the tabs most recently brought to the front, newest first. */
const fronted = new Map<number, number[]>();
/** Tabs handed to a chat, until when Chrome bringing them to the front is undone. */
const quiet = new Map<number, number>();
let listening = false;

const isBlank = (url?: string) => !url || url === 'about:blank';
const urlOf = (tab: chrome.tabs.Tab) => tab.pendingUrl || tab.url || '';

function prune() {
  const since = Date.now() - PAIR_MS;
  opens = opens.filter((o) => o.at >= since);
  created = created.filter((c) => c.at >= since);
}

/**
 * The open a new tab belongs to among those that asked for its address: the one by the tab Chrome
 * names as opener, else the only opener asking. Several tabs asking for the same address (two
 * workspaces opening the same page) is not decided by the address alone.
 */
function pickOpen(matches: typeof opens, chromeOpener: number | undefined) {
  const named = matches.find((o) => o.opener === chromeOpener);
  if (named) return named;
  return new Set(matches.map((o) => o.opener)).size === 1 ? matches[0] : undefined;
}

/** Pairs every new tab whose URL is the one a watched tab asked to open. */
function pairByUrl() {
  prune();
  for (const c of [...created]) {
    const url = urlOf(c.tab);
    const matches = opens.filter((o) => (isBlank(o.url) ? isBlank(url) : o.url === url) && (!ownOpener(o.opener) || c.tab.openerTabId != null));
    const o = pickOpen(matches, c.tab.openerTabId);
    if (!o) continue;
    opens.splice(opens.indexOf(o), 1);
    created = created.filter((x) => x !== c);
    handle(o.opener, c.tab);
  }
}

/**
 * The URL differed (a redirect, a normalised address): an open of the tab Chrome names as opener
 * takes it; else, while only one owner is at work, the oldest open of a tab that does not insist on
 * its own opener; else openerTabId, unless another watched tab's open is waiting (the tab may be its).
 * With several owners at work a tab nobody's open names stays unclaimed rather than going to whoever
 * asked first (workspaces §4.1).
 */
function pairLate(tab: chrome.tabs.Tab) {
  prune();
  const c = created.find((x) => x.tab.id === tab.id);
  if (!c) return;
  created = created.filter((x) => x !== c);
  // A tab with no opener at all (Ctrl+T, one the extension made) was not opened by a page.
  const opener = tab.openerTabId;
  if (opener == null) return;
  const own = opens.findIndex((o) => o.opener === opener);
  const i = own >= 0 ? own : soleOwner() ? opens.findIndex((o) => runs.has(o.opener) && !ownOpener(o.opener)) : -1;
  if (i >= 0) {
    const [o] = opens.splice(i, 1);
    return handle(o.opener, tab);
  }
  if (runs.has(opener) && !opens.some((o) => o.opener !== opener)) handle(opener, tab);
}

function handle(opener: number, tab: chrome.tabs.Tab) {
  const id = tab.id;
  const keep = runOf(opener)?.keep;
  if (id == null || keep === undefined) return;
  if (keep) {
    quiet.set(id, Date.now() + PAIR_MS);
    if (tab.active) backToFront(tab.windowId, id);
    return keep(id);
  }
  fold(opener, id, urlOf(tab));
}

/** Brings back the tab that was in front of the window before `id` took its place. */
function backToFront(windowId: number, id: number) {
  quiet.delete(id);
  const before = (fronted.get(windowId) ?? []).find((x) => x !== id);
  if (before != null) {
    void noteOwnSwitch(before)
      .then(() => chrome.tabs.update(before, { active: true }))
      .catch(() => {});
  }
}

/** Automation run: the page the new tab would show is loaded in the run's tab, and the new tab closed. */
function fold(opener: number, id: number, url: string) {
  const move = async (to?: string) => {
    if (isBlank(to)) return false;
    await chrome.tabs.update(opener, { url: to }).catch(() => {});
    await chrome.tabs.remove(id).catch(() => {});
    return true;
  };
  move(url).then((done) => {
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
}

function listen() {
  if (listening) return;
  listening = true;
  chrome.tabs
    .query({ active: true })
    .then((tabs) => {
      for (const t of tabs) if (t.id != null && !fronted.has(t.windowId)) fronted.set(t.windowId, [t.id]);
    })
    .catch(() => {});
  chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
    fronted.set(windowId, [tabId, ...(fronted.get(windowId) ?? []).filter((x) => x !== tabId)].slice(0, 8));
    if ((quiet.get(tabId) ?? 0) > Date.now()) backToFront(windowId, tabId);
  });
  debuggerManager.onEvent((tabId, method, params: { url?: string }) => {
    if (method !== 'Page.windowOpen' || !runs.has(tabId)) return;
    opens.push({ opener: tabId, url: params?.url ?? '', at: Date.now() });
    pairByUrl();
  });
  chrome.tabs.onCreated.addListener((tab) => {
    if (tab.id == null || !runs.size) return;
    created.push({ tab, at: Date.now() });
    pairByUrl();
    if (created.some((c) => c.tab.id === tab.id)) setTimeout(() => pairLate(tab), FALLBACK_MS);
  });
}

export const newTabs = {
  /**
   * Watch the tabs this tab opens until end(): handed to `onOpened` when given (and kept in the
   * background), otherwise loaded in this tab and closed. With `ownOpener`, only tabs Chrome
   * names this tab as the opener of are its own (never one paired by elimination). `owner`
   * tells whose run it is: end() with the same owner takes that run away and no other.
   */
  begin(tabId: number, onOpened?: OnOpened, opts: { ownOpener?: boolean; owner?: unknown } = {}) {
    listen();
    runs.set(tabId, [...(runs.get(tabId) ?? []), { keep: onOpened ?? null, ownOpener: opts.ownOpener === true, owner: opts.owner }]);
  },
  end(tabId: number, owner?: unknown) {
    const list = runs.get(tabId) ?? [];
    const at = list.findLastIndex((r) => r.owner === owner);
    const rest = at < 0 ? list : [...list.slice(0, at), ...list.slice(at + 1)];
    if (rest.length) runs.set(tabId, rest);
    else runs.delete(tabId);
  },
};
