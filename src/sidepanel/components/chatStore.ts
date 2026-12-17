// The chat kept across closing and reopening the side panel (useSavedChat.ts does the timing).
// It lives in chrome.storage.session: in memory only, so what was typed or read in the chat
// (passwords included) never reaches the disk, and it ends with the browser, as the tab ids it
// refers to do.
import { maskAny } from '../../lib/chats/store';
import { personalTextSecrets } from '../../lib/vault/personal';
import { expandSecretVariants } from '../../lib/vault/store';
import { pruneHistory } from '../../lib/agent/history';
import { interruptedTurn, type PlanStep } from '../../lib/agent/split';
import { chatKey, FIRST_VIEW, type ChatSurface } from '../../lib/chat-session';
import { openTabs } from '../lane-scope';
import { t } from '../../lib/i18n';
import type { ChatMessage, ToolCall } from '../../lib/providers/types';
import type { UIItem } from './chatItems';

export const CHAT_VERSION = 1;
/** Longest output kept per browser action; the tool line still opens to show it. */
export const DETAIL_CHARS = 8_000;
/** The output kept per action when a chat would not fit otherwise. */
const SMALL_DETAIL_CHARS = 1_000;
/**
 * Most one panel's chat may take. storage.session holds 10 MB for the whole extension, shared by
 * the chats of every window and the translation state, so one chat stays well below that.
 */
export const MAX_CHAT_BYTES = 2 * 1024 * 1024;

const INTERRUPTED_RESULT = 'Interrupted: the side panel was closed before this finished.';

export interface ChatSnapshot {
  items: UIItem[];
  /** The conversation sent to the model. */
  history: ChatMessage[];
  /** The tab the agent last worked in. */
  lastTabId: number | null;
  /** Tab id → its number in T1, T2…, so the conversation's tab names keep meaning the same tabs. */
  aliases: [number, number][];
  /** The chat's tabs and who picked them. */
  scope: { ids: number[]; by: 'user' | 'chat' };
  /** Values typed into password-like fields, masked in the chat's exports. */
  secrets: string[];
  /** Set while a request runs: the history's length when it started. */
  runFrom?: number;
  /** Persistent local session id/timestamp so reopening the panel updates the same saved chat. */
  sessionId?: string;
  sessionCreatedAt?: number;
}

export interface SavedChat extends ChatSnapshot {
  version: typeof CHAT_VERSION;
}

export interface RestoredChat extends Omit<ChatSnapshot, 'runFrom'> {
  /** The panel closed during a request, which stopped there. */
  interrupted: boolean;
}

const byteSize = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;

function clipDetail(item: UIItem, max: number): UIItem {
  if (item.kind !== 'tool' || !item.detail || item.detail.length <= max) return item;
  return { ...item, detail: `${item.detail.slice(0, max)}\n…(trimmed when the chat was saved)` };
}

function withoutImages(m: ChatMessage): ChatMessage {
  if ((m.role !== 'user' && m.role !== 'tool') || !m.images?.length) return m;
  return { ...m, images: undefined, content: `${m.content}\n(image removed when the chat was saved)` };
}

function pack(chat: ChatSnapshot, detailChars: number, dropImages: boolean): SavedChat {
  // Older snapshots and screenshots are pruned from every request to the model anyway.
  const history = pruneHistory(chat.history);
  return {
    version: CHAT_VERSION,
    items: chat.items.filter((it) => !(it.kind === 'assistant' && it.streaming)).map((it) => clipDetail(it, detailChars)),
    history: dropImages ? history.map(withoutImages) : history,
    lastTabId: chat.lastTabId,
    aliases: chat.aliases,
    scope: chat.scope,
    secrets: chat.secrets,
    ...(chat.runFrom != null ? { runFrom: chat.runFrom } : {}),
    ...(chat.sessionId ? { sessionId: chat.sessionId } : {}),
    ...(chat.sessionCreatedAt ? { sessionCreatedAt: chat.sessionCreatedAt } : {}),
  };
}

/** The chat as it is saved, shrunk to fit maxBytes; null when even the smallest form does not fit. */
export function packChat(chat: ChatSnapshot, maxBytes = MAX_CHAT_BYTES): SavedChat | null {
  if (personalTextSecrets.size) chat = maskAny(chat, expandSecretVariants(personalTextSecrets)) as ChatSnapshot;
  const roomy = pack(chat, DETAIL_CHARS, false);
  if (byteSize(roomy) <= maxBytes) return roomy;
  const small = pack(chat, SMALL_DETAIL_CHARS, true);
  return byteSize(small) <= maxBytes ? small : null;
}

const ITEM_KINDS = new Set<string>(['user', 'assistant', 'tool', 'error', 'info', 'plan', 'table', 'divider', 'guidance']);
const ROLES = new Set<string>(['system', 'user', 'assistant', 'tool']);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => Number.isInteger(v);
const isItem = (v: unknown) => isRecord(v) && isInt(v.id) && typeof v.kind === 'string' && ITEM_KINDS.has(v.kind);
const isMessage = (v: unknown) => isRecord(v) && typeof v.role === 'string' && ROLES.has(v.role) && typeof v.content === 'string';
const isPair = (v: unknown) => Array.isArray(v) && v.length === 2 && v.every(isInt);

/** A saved chat read back from storage, or null for anything that is not one (a fresh chat then starts). */
export function parseSavedChat(raw: unknown): SavedChat | null {
  if (!isRecord(raw) || raw.version !== CHAT_VERSION) return null;
  const { items, history, lastTabId, aliases, scope, secrets, runFrom, sessionId, sessionCreatedAt } = raw;
  if (!Array.isArray(items) || !items.every(isItem)) return null;
  if (!Array.isArray(history) || !history.every(isMessage)) return null;
  if (lastTabId !== null && !isInt(lastTabId)) return null;
  if (!Array.isArray(aliases) || !aliases.every(isPair)) return null;
  if (!isRecord(scope) || !Array.isArray(scope.ids) || !scope.ids.every(isInt) || (scope.by !== 'user' && scope.by !== 'chat')) return null;
  if (!Array.isArray(secrets) || !secrets.every((s) => typeof s === 'string')) return null;
  if (runFrom !== undefined && !isInt(runFrom)) return null;
  return {
    version: CHAT_VERSION,
    items: items as UIItem[],
    history: history as ChatMessage[],
    lastTabId,
    aliases: aliases as [number, number][],
    scope: { ids: scope.ids as number[], by: scope.by },
    secrets: secrets as string[],
    ...(runFrom !== undefined ? { runFrom } : {}),
    ...(typeof sessionId === 'string' && sessionId ? { sessionId } : {}),
    ...(typeof sessionCreatedAt === 'number' && Number.isFinite(sessionCreatedAt) ? { sessionCreatedAt } : {}),
  };
}

/** Gives every tool call without a result one, so the next request is a valid conversation for every API. */
function closeToolCalls(history: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  let open: ToolCall[] = [];
  const close = () => {
    for (const c of open) out.push({ role: 'tool', toolCallId: c.id, name: c.name, content: INTERRUPTED_RESULT });
    open = [];
  };
  for (const m of history) {
    if (m.role === 'tool') {
      open = open.filter((c) => c.id !== m.toolCallId);
      out.push(m);
      continue;
    }
    close();
    out.push(m);
    if (m.role === 'assistant' && m.toolCalls?.length) open = m.toolCalls;
  }
  close();
  return out;
}

/** The last request in the chat and the plan it got, if any. */
function lastRequest(items: UIItem[]): { text: string; plan: PlanStep[] } | null {
  const at = items.findLastIndex((it) => it.kind === 'user');
  if (at < 0) return null;
  const user = items[at] as Extract<UIItem, { kind: 'user' }>;
  const plan = items.slice(at + 1).find((it): it is Extract<UIItem, { kind: 'plan' }> => it.kind === 'plan');
  return { text: user.text, plan: plan?.steps ?? [] };
}

function settle(item: UIItem): UIItem {
  if (item.kind === 'tool' && item.status === 'running') return { ...item, status: 'error', detail: t('패널이 닫혀 끝나지 않았습니다.', 'Did not finish: the panel was closed.') };
  if (item.kind === 'guidance' && item.state === 'pending') return { ...item, state: 'discarded' };
  if (item.kind === 'plan') return { ...item, steps: item.steps.map((s) => (s.status === 'running' ? { ...s, status: 'pending' as const } : s)) };
  return item;
}

/** A saved chat ready to go on. A request the panel closed on is marked as stopped, in the chat and in the history. */
export function restoreChat(saved: SavedChat): RestoredChat {
  const { version: _version, runFrom, ...chat } = saved;
  if (runFrom == null) return { ...chat, interrupted: false };
  const request = lastRequest(chat.items);
  // A planned request (or one stopped before its first model call) is not in the history yet.
  const missing = chat.history.length <= runFrom && request;
  const history = closeToolCalls(chat.history);
  const nextId = Math.max(0, ...chat.items.map((it) => it.id)) + 1;
  const note: UIItem = {
    id: nextId,
    kind: 'info',
    text: t('패널이 닫혀 작업이 중간에 멈췄습니다. 이어서 하려면 "계속"이라고 보내세요.', 'The panel was closed, so this run stopped part way. Send "continue" to pick it up.'),
  };
  return {
    ...chat,
    items: [...chat.items.map(settle), note],
    history: missing ? [...history, interruptedTurn(request.text, request.plan)] : history,
    interrupted: true,
  };
}

/** A view's saved chat, without the tabs closed since. */
export async function loadChat(surface: ChatSurface, view: string = FIRST_VIEW): Promise<SavedChat | null> {
  const key = chatKey(surface, view);
  const saved = parseSavedChat((await chrome.storage.session.get(key))[key]);
  if (!saved) return null;
  const open = new Set(await openTabs(saved.lastTabId == null ? saved.scope.ids : [...new Set([...saved.scope.ids, saved.lastTabId])]));
  return {
    ...saved,
    scope: { ...saved.scope, ids: saved.scope.ids.filter((id) => open.has(id)) },
    lastTabId: saved.lastTabId != null && open.has(saved.lastTabId) ? saved.lastTabId : null,
  };
}

export type StoreResult = 'saved' | 'cleared' | 'too-big';

/** Saves a view's chat; an empty chat, or one too big to keep, removes the saved one. */
export async function storeChat(surface: ChatSurface, chat: ChatSnapshot, view: string = FIRST_VIEW): Promise<StoreResult> {
  const key = chatKey(surface, view);
  const saved = chat.items.length ? packChat(chat) : null;
  if (!saved) {
    await chrome.storage.session.remove(key);
    return chat.items.length ? 'too-big' : 'cleared';
  }
  try {
    await chrome.storage.session.set({ [key]: saved });
  } catch (e) {
    // Usually the shared quota is full: give back the older copy's space to the other users of
    // session storage (translation state, the right-click prompt) rather than keep a stale chat.
    await chrome.storage.session.remove(key).catch(() => {});
    throw e;
  }
  return 'saved';
}

type DropListener = (key: string) => void;
const dropListeners = new Set<DropListener>();

/** Calls `listener` with the storage key of every chat dropped by `dropChat`; returns the way to stop. */
export function onChatDropped(listener: DropListener): () => void {
  dropListeners.add(listener);
  return () => void dropListeners.delete(listener);
}

/** Forgets a view's saved chat: the view was closed. A save still waiting for it is cancelled first. */
export async function dropChat(surface: ChatSurface, view: string): Promise<void> {
  dropListeners.forEach((listener) => listener(chatKey(surface, view)));
  await chrome.storage.session.remove(chatKey(surface, view));
}
