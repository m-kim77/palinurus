// What a session screen keeps across closing and reopening the side panel (session-screen §8):
// the typed draft and the view mode, and nothing else. Photos waiting to be sent, scroll, opened
// items and the like are memory only and never reach storage.
// It lives in chrome.storage.session: in memory, so a draft (passwords included) never reaches the
// disk and ends with the browser. Lane ids change on a reopen, so entries are keyed by what lasts:
// the conversation and view for a chat, the helper's session_id for a CLI.

export type ViewMode = 'chat' | 'raw';

export type SessionRef =
  | { kind: 'chat'; conversationId: string; viewId: string }
  | { kind: 'cli'; sessionId: string };

export interface SessionUiState {
  draft: string;
  view: ViewMode;
}

export const UI_STATE_VERSION = 1;
/** Longest draft kept; a longer one is cut when saved. */
export const MAX_DRAFT_CHARS = 20_000;
/** Longest id accepted as part of a key. */
const MAX_ID_CHARS = 200;
const KEY_PREFIX = 'ui:';

export const DEFAULT_UI_STATE: SessionUiState = { draft: '', view: 'chat' };

const isDefault = (s: SessionUiState) => s.draft === '' && s.view === DEFAULT_UI_STATE.view;

function part(id: string): string | null {
  if (typeof id !== 'string' || id === '' || id.length > MAX_ID_CHARS) return null;
  return encodeURIComponent(id);
}

/** The storage key of a session, or null when an id is empty or too long to be one. */
export function uiStateKey(ref: SessionRef): string | null {
  if (ref.kind === 'cli') {
    const id = part(ref.sessionId);
    return id && `${KEY_PREFIX}cli:${id}`;
  }
  const conversation = part(ref.conversationId);
  const view = part(ref.viewId);
  return conversation && view && `${KEY_PREFIX}chat:${conversation}:${view}`;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** What was read back from storage, or null when it is not a valid entry (wrong shape, version, view or size). */
export function parseUiState(raw: unknown): SessionUiState | null {
  if (!isRecord(raw) || raw.version !== UI_STATE_VERSION) return null;
  const { draft, view } = raw;
  if (typeof draft !== 'string' || draft.length > MAX_DRAFT_CHARS) return null;
  if (view !== 'chat' && view !== 'raw') return null;
  return { draft, view };
}

/** The saved state of a session; the default one when nothing valid is saved. */
export async function loadUiState(ref: SessionRef): Promise<SessionUiState> {
  const key = uiStateKey(ref);
  if (!key) return DEFAULT_UI_STATE;
  const data = await chrome.storage.session.get(key);
  return parseUiState(data[key]) ?? DEFAULT_UI_STATE;
}

/** Cuts text to `max` UTF-16 units without leaving half of a surrogate pair at the end. */
function clipText(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** Saves a session's state. A state that is all default removes the entry instead. */
export async function saveUiState(ref: SessionRef, state: SessionUiState): Promise<void> {
  const key = uiStateKey(ref);
  if (!key) return;
  const next: SessionUiState = {
    draft: clipText(state.draft, MAX_DRAFT_CHARS),
    view: state.view === 'raw' ? 'raw' : 'chat',
  };
  if (isDefault(next)) {
    await chrome.storage.session.remove(key);
    return;
  }
  await chrome.storage.session.set({ [key]: { version: UI_STATE_VERSION, ...next } });
}

type DropListener = (key: string) => void;
const dropListeners = new Set<DropListener>();

/** Calls `listener` with the key of every entry removed because its session ended; returns the way to stop. */
export function onUiStateDropped(listener: DropListener): () => void {
  dropListeners.add(listener);
  return () => void dropListeners.delete(listener);
}

/** Removes a session's entry; call it when the session ends. Writes still waiting for it are cancelled first. */
export async function dropUiState(ref: SessionRef): Promise<void> {
  const key = uiStateKey(ref);
  if (!key) return;
  dropListeners.forEach((listener) => listener(key));
  await chrome.storage.session.remove(key);
}

/** Removes the entries of every session not in `live`: those that ended while no panel was open. */
export async function dropEndedUiStates(live: readonly SessionRef[]): Promise<void> {
  const keep = new Set(live.map(uiStateKey));
  const stale = Object.keys(await chrome.storage.session.get(null)).filter((k) => k.startsWith(KEY_PREFIX) && !keep.has(k));
  if (!stale.length) return;
  stale.forEach((key) => dropListeners.forEach((listener) => listener(key)));
  await chrome.storage.session.remove(stale);
}
