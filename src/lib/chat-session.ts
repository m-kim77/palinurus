// The chat of each side panel is kept in chrome.storage.session (sidepanel/components/chatStore.ts),
// one entry per conversation tab (view) of the panel.
import { t } from './i18n';

/** Where a panel lives: a window's side panel, or sidepanel.html opened in a tab (?tabId=, tests). */
export interface ChatSurface {
  kind: 'window' | 'tab';
  id: number;
}

/** The panel's first conversation tab: the only one while the session screen is off. */
export const FIRST_VIEW = 'v1';

/**
 * Who a view's tool calls are, for what the tools keep per caller (@captures/, the read store): one
 * per view, so a view's AI never sees another view's captures. Not a storage key.
 */
export const chatClientId = (view: string = FIRST_VIEW): string => `chat:${view}`;

const CHAT_PREFIX = 'chat:';
const VIEWS_PREFIX = 'chatviews:';
/** The session-screen drafts of a panel's views (sessions/ui-state.ts keys them by surfaceId and view). */
const DRAFT_PREFIX = 'ui:chat:';
const VIEW_RE = /^v[1-9]\d{0,5}$/;
const KEY_RE = /^chat:(window|tab):(\d+)(?::(v[1-9]\d{0,5}))?$/;
const VIEWS_RE = /^chatviews:(window|tab):(\d+)$/;
const DRAFT_RE = /^ui:chat:(window|tab)%3A(\d+):/;

/** "window:3": the panel's own name, which lasts while its window or tab does (lane ids do not). */
export function surfaceId(surface: ChatSurface): string {
  return `${surface.kind}:${surface.id}`;
}

/**
 * The storage key of a view's chat. The first view keeps the key a panel had before it could have
 * several, so a chat saved before an update comes back in it; the others add their view id.
 */
export function chatKey(surface: ChatSurface, view: string = FIRST_VIEW): string {
  const base = `${CHAT_PREFIX}${surfaceId(surface)}`;
  return view === FIRST_VIEW ? base : `${base}:${view}`;
}

/** The key of the panel's list of views (kept only while the session screen is on). */
export function chatViewsKey(surface: ChatSurface): string {
  return `${VIEWS_PREFIX}${surfaceId(surface)}`;
}

export const isViewId = (v: unknown): v is string => typeof v === 'string' && VIEW_RE.test(v);

/** The id for a new view: one past the highest in use, so a closed view's id is not handed out again while the panel lives. */
export function nextViewId(views: readonly string[], highest = 0): string {
  const used = views.filter(isViewId).map((v) => Number(v.slice(1)));
  return `v${Math.max(highest, 0, ...used) + 1}`;
}

/** The panel's views as saved: the first one always, each id once, in order. */
export function parseChatViews(raw: unknown): string[] {
  const ids = Array.isArray(raw) ? raw.filter(isViewId) : [];
  return [...new Set([FIRST_VIEW, ...ids])];
}

export async function loadChatViews(surface: ChatSurface): Promise<string[]> {
  const key = chatViewsKey(surface);
  return parseChatViews((await chrome.storage.session.get(key))[key]);
}

export async function storeChatViews(surface: ChatSurface, views: readonly string[]): Promise<void> {
  const list = parseChatViews(views);
  const key = chatViewsKey(surface);
  if (list.length <= 1) await chrome.storage.session.remove(key);
  else await chrome.storage.session.set({ [key]: list });
}

/** The side panel is not in a tab; sidepanel.html opened as a page (?tabId=, tests) is, and keeps its own chat. */
export async function currentSurface(): Promise<ChatSurface> {
  const tab = await chrome.tabs.getCurrent();
  if (tab?.id != null) return { kind: 'tab', id: tab.id };
  const { id } = await chrome.windows.getCurrent();
  if (id == null) throw new Error(t('창을 찾을 수 없습니다', 'no window found'));
  return { kind: 'window', id };
}

/** Whether a session-storage key is one of a surface's chats, its view list or its views' drafts. */
function keyOfSurface(key: string): ChatSurface | null {
  const m = KEY_RE.exec(key) ?? VIEWS_RE.exec(key) ?? DRAFT_RE.exec(key);
  return m ? { kind: m[1] as ChatSurface['kind'], id: Number(m[2]) } : null;
}

const isOwnKey = (key: string) => key.startsWith(CHAT_PREFIX) || key.startsWith(VIEWS_PREFIX) || key.startsWith(DRAFT_PREFIX);

/** The key sessions/ui-state.ts keeps a view's draft under (its conversation is the surface). */
const draftKey = (surface: ChatSurface, view: string) => `${DRAFT_PREFIX}${encodeURIComponent(surfaceId(surface))}:${encodeURIComponent(view)}`;

/**
 * Removes the chats, the view list and the drafts of a panel whose window or tab closed. Only the
 * keys the list names are read (this runs on every closed tab); dropClosedChats sweeps up the rest.
 */
export async function dropSurfaceChats(surface: ChatSurface): Promise<void> {
  const views = await loadChatViews(surface);
  await chrome.storage.session.remove([chatViewsKey(surface), ...views.flatMap((v) => [chatKey(surface, v), draftKey(surface, v)])]);
}

const tabOpen = (id: number) => chrome.tabs.get(id).then(
  () => true,
  () => false,
);

/**
 * Removes the chats of windows and tabs that are gone. A closing window's panel can still write
 * its chat after the window's own cleanup ran; the next panel to open sweeps that up.
 */
export async function dropClosedChats(): Promise<void> {
  const keys = Object.keys(await chrome.storage.session.get(null)).filter(isOwnKey);
  if (!keys.length) return;
  const windows = new Set((await chrome.windows.getAll()).map((w) => w.id));
  const closed = await Promise.all(
    keys.map(async (key) => {
      const s = keyOfSurface(key);
      // A draft key of a CLI or another conversation is not a panel's: ui-state looks after those.
      if (!s) return key.startsWith(DRAFT_PREFIX) ? null : key;
      const open = s.kind === 'window' ? windows.has(s.id) : await tabOpen(s.id);
      return open ? null : key;
    }),
  );
  const drop = closed.filter((k): k is string => k != null);
  if (drop.length) await chrome.storage.session.remove(drop);
}
