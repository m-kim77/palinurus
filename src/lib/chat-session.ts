// The chat of each side panel is kept in chrome.storage.session (sidepanel/components/chatStore.ts).

/** Where a panel lives: a window's side panel, or sidepanel.html opened in a tab (?tabId=, tests). */
export interface ChatSurface {
  kind: 'window' | 'tab';
  id: number;
}

const CHAT_PREFIX = 'chat:';
const KEY_RE = /^chat:(window|tab):(\d+)$/;

export function chatKey(surface: ChatSurface): string {
  return `${CHAT_PREFIX}${surface.kind}:${surface.id}`;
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
  const keys = Object.keys(await chrome.storage.session.get(null)).filter((k) => k.startsWith(CHAT_PREFIX));
  if (!keys.length) return;
  const windows = new Set((await chrome.windows.getAll()).map((w) => w.id));
  const closed = await Promise.all(
    keys.map(async (key) => {
      const m = KEY_RE.exec(key);
      if (!m) return key;
      const id = Number(m[2]);
      const open = m[1] === 'window' ? windows.has(id) : await tabOpen(id);
      return open ? null : key;
    }),
  );
  const drop = closed.filter((k): k is string => k != null);
  if (drop.length) await chrome.storage.session.remove(drop);
}
