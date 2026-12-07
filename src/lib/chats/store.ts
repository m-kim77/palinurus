import { pruneHistory } from '../agent/history';
import { MASK, maskSecrets } from '../agent/steps';
import type { ChatMessage, ToolCall } from '../providers/types';
import type { UIItem } from '../../sidepanel/components/chatItems';

export const CHATS_INDEX_KEY = 'chats:index';
export const MAX_SAVED_CHATS = 50;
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

function maskAny(value: unknown, secretList: string[]): unknown {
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
    return {
      role: 'tool',
      toolCallId: m.toolCallId,
      name: m.name,
      content: hadImages ? `${maskedContent}\n${IMAGE_OMITTED}` : maskedContent,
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
        detail: item.detail ? mask(item.detail) : undefined,
        sources: item.sources?.map((s) => ({ ...s, title: mask(s.title), url: mask(s.url) })),
        step: item.step ? (maskAny(item.step, secretList) as UIItem extends { step?: infer S } ? S : never) : undefined,
      };
    case 'error':
    case 'info':
      return { ...item, text: mask(item.text) };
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

/** Prepares a chat session for persistent storage: strips images/tabs/secrets and masks sensitive values. */
export function prepareSessionForSave(input: SaveSessionInput, now = Date.now()): StoredChatSession {
  const secretList = [...(input.secrets ?? [])].filter(Boolean);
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
  return {
    id,
    title,
    createdAt,
    updatedAt: now,
    messageCount,
    ...(input.model ? { model: input.model } : {}),
    items,
    history,
  };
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
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items) || !Array.isArray(raw.history)) return null;
  return raw as unknown as StoredChatSession;
}

export async function saveChatSession(input: SaveSessionInput, now = Date.now()): Promise<StoredChatSession> {
  const session = prepareSessionForSave(input, now);
  const meta: ChatSessionMeta = {
    id: session.id,
    title: session.title,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messageCount: session.messageCount,
    ...(session.model ? { model: session.model } : {}),
  };
  const prev = await listChatSessions();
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
}

export async function deleteChatSession(id: string): Promise<ChatSessionMeta[]> {
  const prev = await listChatSessions();
  const next = prev.filter((x) => x.id !== id);
  await chrome.storage.local.set({ [CHATS_INDEX_KEY]: next });
  await chrome.storage.local.remove(chatItemKey(id));
  return next;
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
