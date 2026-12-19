import { pruneHistory } from '../agent/history';
import { MASK, maskSecrets } from '../agent/steps';
import { personalTextSecrets } from '../vault/personal';
import { expandSecretVariants, sessionActiveSecrets } from '../vault/store';
import type { ChatMessage, ToolCall } from '../providers/types';
import type { UIItem } from '../../sidepanel/components/chatItems';

export const CHATS_INDEX_KEY = 'chats:index';
export const MAX_SAVED_CHATS = 50;
/** Same per-action detail cap as session chatStore.ts. */
export const DETAIL_CHARS = 8_000;
/** Same per-chat byte cap as session chatStore.ts. */
export const MAX_CHAT_BYTES = 2 * 1024 * 1024;
const TOOL_HISTORY_CHARS = 2_000;
const WEB_SAVED_CHARS = 500;
const SMALL_TOOL_CHARS = 400;
export const chatItemKey = (id: string) => `chats:item:${id}`;

export interface ChatSessionMeta {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  model?: string;
}

export interface StoredChatSession extends ChatSessionMeta {
  items: UIItem[];
  history: ChatMessage[];
}

export interface SaveSessionInput {
  id?: string;
  createdAt?: number;
  model?: string;
  items: UIItem[];
  history: ChatMessage[];
  secrets?: Iterable<string>;
}

const IMAGE_OMITTED = '(screenshot omitted when saved)';
const SNAPSHOT_OMITTED = '(earlier page snapshot omitted)';
const SNAPSHOT_RE = /<page_(?:snapshot|changes)>[\s\S]*?<\/page_(?:snapshot|changes)>/g;
const WEB_RE = /<web_content>([\s\S]*?)<\/web_content>/g;

const byteSize = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;

function clipText(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…(trimmed when the chat was saved)`;
}

function trimWebContent(content: string, maxInner = WEB_SAVED_CHARS): string {
  return content.replace(WEB_RE, (whole, inner: string) =>
    inner.length <= maxInner ? whole : `<web_content>${inner.slice(0, maxInner)}\n…(web content trimmed when saved)\n</web_content>`,
  );
}

export function maskAny(value: unknown, secretList: string[]): unknown {
  if (!secretList.length) return value;
  if (typeof value === 'string') return maskSecrets(value, secretList);
  if (typeof value === 'number') {
    const s = String(value);
    return secretList.includes(s) ? MASK : value;
  }
  if (Array.isArray(value)) return value.map((v) => maskAny(v, secretList));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = maskAny(v, secretList);
    return out;
  }
  return value;
}

function closeOpenToolCalls(history: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  let open: ToolCall[] = [];
  const flush = () => {
    for (const c of open) {
      out.push({ role: 'tool', toolCallId: c.id, name: c.name, content: 'Interrupted before finishing.' });
    }
    open = [];
  };
  for (const m of history) {
    if (m.role === 'tool' && open.length) {
      open = open.filter((c) => c.id !== m.toolCallId);
      out.push(m);
      continue;
    }
    if (open.length) flush();
    out.push(m);
    if (m.role === 'assistant' && m.toolCalls?.length) open = [...m.toolCalls];
  }
  if (open.length) flush();
  return out;
}

function stripSnapshots(content: string): string {
  return content.replace(SNAPSHOT_RE, SNAPSHOT_OMITTED);
}

function sanitizeMessage(m: ChatMessage, secretList: string[]): ChatMessage {
  const stripped = stripSnapshots(m.content);
  const maskedContent = secretList.length ? maskSecrets(stripped, secretList) : stripped;
  if (m.role === 'user') {
    const hadImages = !!m.images?.length;
    return {
      role: 'user',
      content: hadImages ? `${maskedContent}\n${IMAGE_OMITTED}` : maskedContent,
    };
  }
  if (m.role === 'tool') {
    const hadImages = !!m.images?.length;
    const trimmed = clipText(trimWebContent(maskedContent), TOOL_HISTORY_CHARS);
    return {
      role: 'tool',
      toolCallId: m.toolCallId,
      name: m.name,
      content: hadImages ? `${trimmed}\n${IMAGE_OMITTED}` : trimmed,
    };
  }
  if (m.role === 'assistant') {
    return {
      role: 'assistant',
      content: maskedContent,
      ...(m.reasoning ? { reasoning: secretList.length ? maskSecrets(m.reasoning, secretList) : m.reasoning } : {}),
      ...(m.toolCalls?.length
        ? {
            toolCalls: m.toolCalls.map((c) => ({
              id: c.id,
              name: c.name,
              arguments: maskAny(c.arguments, secretList) as Record<string, unknown>,
            })),
          }
        : {}),
    };
  }
  return { role: 'system', content: maskedContent };
}

function sanitizeItem(item: UIItem, secretList: string[]): UIItem {
  const mask = (s: string) => (secretList.length ? maskSecrets(s, secretList) : s);
  switch (item.kind) {
    case 'user':
      return { ...item, text: mask(item.text), url: item.url ? mask(item.url) : undefined, tab: undefined };
    case 'assistant':
      return {
        ...item,
        text: mask(item.text),
        reasoning: item.reasoning ? mask(item.reasoning) : undefined,
        streaming: undefined,
      };
    case 'tool':
      return {
        ...item,
        status: item.status === 'running' ? 'error' : item.status,
        label: mask(item.label),
        detail: item.detail ? clipText(trimWebContent(mask(stripSnapshots(item.detail))), DETAIL_CHARS) : undefined,
        sources: item.sources?.map((s) => ({ ...s, title: mask(s.title), url: mask(s.url) })),
        step: item.step ? (maskAny(item.step, secretList) as UIItem extends { step?: infer S } ? S : never) : undefined,
        steps: item.steps ? (maskAny(item.steps, secretList) as UIItem extends { steps?: infer S } ? S : never) : undefined,
      };
    case 'error':
    case 'info':
      return { ...item, text: mask(item.text) };
    case 'divider':
      return item;
    // A pending instruction belongs to a run that is over once the chat is stored.
    case 'guidance':
      return { ...item, text: mask(item.text), state: item.state === 'pending' ? 'discarded' : item.state };
    case 'plan':
      return {
        ...item,
        steps: item.steps.map((s) => ({
          ...s,
          text: mask(s.text),
          note: s.note ? mask(s.note) : undefined,
        })),
      };
    case 'table':
      return {
        ...item,
        title: item.title ? mask(item.title) : undefined,
        columns: item.columns.map(mask),
        rows: item.rows.map((r) => r.map(mask)),
      };
  }
}

export function deriveTitle(items: UIItem[]): string {
  const firstUser = items.find((it) => it.kind === 'user');
  const raw = firstUser && firstUser.kind === 'user' ? firstUser.text.replace(/\s+/g, ' ').trim() : '';
  if (!raw) return 'Untitled chat';
  return raw.length > 60 ? `${raw.slice(0, 59)}…` : raw;
}

export class ChatSizeLimitError extends Error {
  constructor(bytes: number, limit: number) {
    super(`Chat exceeds storage size limit (${Math.ceil(bytes / 1024)} KiB > ${Math.floor(limit / 1024)} KiB).`);
    this.name = 'ChatSizeLimitError';
  }
}

function firstTwoIndices<T>(list: readonly T[], pred: (item: T) => boolean): [number, number] {
  let first = -1;
  for (let i = 0; i < list.length; i++) {
    if (!pred(list[i])) continue;
    if (first < 0) first = i;
    else return [first, i];
  }
  return [first, -1];
}

function fitSessionBytes(session: StoredChatSession, maxBytes: number): StoredChatSession {
  if (byteSize(session) <= maxBytes) return session;
  const items = session.items.map((it) => ({ ...it }));
  const history = session.history.map((m) => ({ ...m }));
  const out: StoredChatSession = { ...session, items, history };

  // Pass 1: shrink oldest tool details and history tool messages first.
  const toolItemIndices = items.map((it, i) => (it.kind === 'tool' ? i : -1)).filter((i) => i >= 0);
  const toolMsgIndices = history.map((m, i) => (m.role === 'tool' ? i : -1)).filter((i) => i >= 0);
  const maxLen = Math.max(toolItemIndices.length, toolMsgIndices.length);

  for (let k = 0; k < maxLen && byteSize(out) > maxBytes; k++) {
    const ti = toolItemIndices[k];
    if (ti != null) {
      const it = items[ti];
      if (it.kind === 'tool' && it.detail && it.detail.length > SMALL_TOOL_CHARS) {
        items[ti] = { ...it, detail: clipText(it.detail, SMALL_TOOL_CHARS) };
      }
    }
    if (byteSize(out) <= maxBytes) return out;
    const mi = toolMsgIndices[k];
    if (mi != null) {
      const m = history[mi];
      if (m.role === 'tool' && m.content.length > SMALL_TOOL_CHARS) {
        history[mi] = { ...m, content: clipText(m.content, SMALL_TOOL_CHARS) };
      }
    }
  }

  // Pass 2: if still over cap, omit oldest tool details/outputs altogether.
  for (let k = 0; k < maxLen && byteSize(out) > maxBytes; k++) {
    const ti = toolItemIndices[k];
    if (ti != null) {
      const it = items[ti];
      if (it.kind === 'tool') {
        items[ti] = { ...it, detail: it.detail ? '(trimmed to fit storage limit)' : undefined, sources: undefined };
      }
    }
    if (byteSize(out) <= maxBytes) return out;
    const mi = toolMsgIndices[k];
    if (mi != null) {
      const m = history[mi];
      if (m.role === 'tool') {
        history[mi] = { ...m, content: '(tool output omitted to fit storage limit)' };
      }
    }
  }

  // Pass 3: drop the oldest whole user turns (never splitting assistant toolCalls from their tool results).
  while (byteSize(out) > maxBytes) {
    const [, nextUiTurn] = firstTwoIndices(out.items, (it) => it.kind === 'user');
    const [firstHistTurn, nextHistTurn] = firstTwoIndices(out.history, (m) => m.role === 'user');
    if (nextUiTurn < 0 && nextHistTurn < 0) break;
    let droppedHist = 0;
    if (nextHistTurn >= 0) {
      droppedHist = nextHistTurn - firstHistTurn;
      out.history = [...out.history.slice(0, firstHistTurn), ...out.history.slice(nextHistTurn)];
    }
    if (nextUiTurn >= 0) {
      out.items = out.items.slice(nextUiTurn);
    }
    if (droppedHist > 0) {
      out.items = out.items.map((it) =>
        it.kind === 'user' && typeof it.historyIndex === 'number'
          ? { ...it, historyIndex: Math.max(0, it.historyIndex - droppedHist) }
          : it,
      );
    }
    out.messageCount = out.items.filter((it) => it.kind === 'user').length;
  }

  const finalSize = byteSize(out);
  if (finalSize > maxBytes) {
    throw new ChatSizeLimitError(finalSize, maxBytes);
  }
  return out;
}

/** Prepares a chat session for persistent storage: strips images/tabs/secrets and masks sensitive values. */
export function prepareSessionForSave(input: SaveSessionInput, now = Date.now(), maxBytes = MAX_CHAT_BYTES): StoredChatSession {
  const rawSecrets = new Set<string>(sessionActiveSecrets);
  for (const s of personalTextSecrets) rawSecrets.add(s);
  if (input.secrets) for (const s of input.secrets) if (s) rawSecrets.add(s);
  const secretList = expandSecretVariants(rawSecrets);
  const items = input.items
    .filter((it) => !(it.kind === 'assistant' && it.streaming))
    .map((it) => {
      const cleaned = sanitizeItem(it, secretList);
      // Do not carry session-specific tab aliases across restarts.
      return cleaned.kind === 'user' ? { ...cleaned, tab: undefined } : cleaned;
    });
  const history = closeOpenToolCalls(pruneHistory(input.history)).map((m) => sanitizeMessage(m, secretList));
  const title = deriveTitle(items);
  const id = input.id || `chat_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const createdAt = input.createdAt || now;
  const messageCount = items.filter((it) => it.kind === 'user').length;
  return fitSessionBytes(
    {
      id,
      title,
      createdAt,
      updatedAt: now,
      messageCount,
      ...(input.model ? { model: input.model } : {}),
      items,
      history,
    },
    maxBytes,
  );
}

const VALID_ITEM_KINDS = new Set(['user', 'assistant', 'tool', 'error', 'info', 'plan', 'table', 'divider', 'guidance']);
const VALID_ROLES = new Set(['system', 'user', 'assistant', 'tool']);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function isValidStoredItem(v: unknown): v is UIItem {
  if (!isRecord(v) || !Number.isInteger(v.id) || typeof v.kind !== 'string' || !VALID_ITEM_KINDS.has(v.kind)) return false;
  switch (v.kind) {
    case 'user':
      return typeof v.text === 'string' && Array.isArray(v.attachments);
    case 'assistant':
    case 'error':
    case 'info':
      return typeof v.text === 'string';
    case 'tool':
      return typeof v.label === 'string' && (v.status === 'running' || v.status === 'ok' || v.status === 'error');
    case 'plan':
      return Array.isArray(v.steps);
    case 'divider':
      return isRecord(v.model) && typeof v.model.name === 'string' && typeof v.model.model === 'string';
    case 'guidance':
      return typeof v.text === 'string' && (v.mode === 'add' || v.mode === 'change');
    case 'table':
      return Array.isArray(v.columns) && Array.isArray(v.rows);
    default:
      return false;
  }
}

export function isValidStoredMessage(v: unknown): v is ChatMessage {
  if (!isRecord(v) || typeof v.role !== 'string' || !VALID_ROLES.has(v.role) || typeof v.content !== 'string') return false;
  if (v.role === 'tool' && (typeof v.toolCallId !== 'string' || typeof v.name !== 'string')) return false;
  if (v.toolCalls !== undefined && !Array.isArray(v.toolCalls)) return false;
  return true;
}

export class ChatSessionDeletedError extends Error {
  constructor(id: string) {
    super(`Chat session "${id}" was deleted.`);
    this.name = 'ChatSessionDeletedError';
  }
}

const CHATS_LOCK_NAME = 'palinurus:chats';

/** Serializes save/delete read-modify-write across side-panel windows via Web Locks, falling back to an in-module queue. */
let chatWriteQueue: Promise<void> = Promise.resolve();
function enqueueChatWrite<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (locks && typeof locks.request === 'function') {
    return locks.request(CHATS_LOCK_NAME, () => fn());
  }
  const next = chatWriteQueue.then(fn, fn);
  chatWriteQueue = next.then(
    () => {},
    () => {},
  );
  return next;
}

export async function listChatSessions(): Promise<ChatSessionMeta[]> {
  const r = await chrome.storage.local.get(CHATS_INDEX_KEY);
  const raw = r[CHATS_INDEX_KEY];
  if (!Array.isArray(raw)) return [];
  return raw.filter((x): x is ChatSessionMeta => !!x && typeof x === 'object' && typeof x.id === 'string' && typeof x.title === 'string');
}

export async function loadChatSession(id: string): Promise<StoredChatSession | null> {
  const key = chatItemKey(id);
  const r = await chrome.storage.local.get(key);
  const raw = r[key] as Record<string, unknown> | undefined;
  if (!isRecord(raw) || typeof raw.id !== 'string' || !Array.isArray(raw.items) || !Array.isArray(raw.history)) return null;
  if (!raw.items.every(isValidStoredItem) || !raw.history.every(isValidStoredMessage)) return null;
  return raw as unknown as StoredChatSession;
}

export async function saveChatSession(input: SaveSessionInput, now = Date.now()): Promise<StoredChatSession> {
  const isExisting = Boolean(input.id && input.createdAt);
  const session = prepareSessionForSave(input, now);
  const meta: ChatSessionMeta = {
    id: session.id,
    title: session.title,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messageCount: session.messageCount,
    ...(session.model ? { model: session.model } : {}),
  };
  return enqueueChatWrite(async () => {
    const prev = await listChatSessions();
    if (isExisting && !prev.some((x) => x.id === session.id)) {
      throw new ChatSessionDeletedError(session.id);
    }
    const next = [meta, ...prev.filter((x) => x.id !== session.id)];
    const kept = next.slice(0, MAX_SAVED_CHATS);
    const evicted = next.slice(MAX_SAVED_CHATS);
    await chrome.storage.local.set({
      [chatItemKey(session.id)]: session,
      [CHATS_INDEX_KEY]: kept,
    });
    if (evicted.length) {
      await chrome.storage.local.remove(evicted.map((x) => chatItemKey(x.id)));
    }
    return session;
  });
}

export async function deleteChatSession(id: string): Promise<ChatSessionMeta[]> {
  return enqueueChatWrite(async () => {
    const prev = await listChatSessions();
    const next = prev.filter((x) => x.id !== id);
    await chrome.storage.local.set({ [CHATS_INDEX_KEY]: next });
    await chrome.storage.local.remove(chatItemKey(id));
    return next;
  });
}

/**
 * Truncates items and history right before the chosen user item so it can be retried or edited.
 * Uses the recorded `historyIndex` when present, falling back to matching the N-th user message.
 */
export function truncateChatAtUserItem(
  items: UIItem[],
  history: ChatMessage[],
  userItemId: number,
): { text: string; items: UIItem[]; history: ChatMessage[] } | null {
  const idx = items.findIndex((it) => it.id === userItemId && it.kind === 'user');
  if (idx < 0) return null;
  const target = items[idx];
  if (target.kind !== 'user') return null;

  let historyCut: number;
  if (typeof target.historyIndex === 'number' && Number.isInteger(target.historyIndex)) {
    historyCut = Math.max(0, Math.min(history.length, target.historyIndex));
  } else {
    // Fallback for older items without historyIndex: locate the N-th user message in history.
    const userOrdinal = items.slice(0, idx).filter((it) => it.kind === 'user').length;
    let seen = 0;
    historyCut = history.length;
    for (let i = 0; i < history.length; i++) {
      if (history[i].role === 'user') {
        if (seen === userOrdinal) {
          historyCut = i;
          break;
        }
        seen += 1;
      }
    }
  }
  return {
    text: target.text,
    items: items.slice(0, idx),
    history: history.slice(0, historyCut),
  };
}
