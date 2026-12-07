import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chatItemKey,
  CHATS_INDEX_KEY,
  deleteChatSession,
  listChatSessions,
  loadChatSession,
  MAX_SAVED_CHATS,
  prepareSessionForSave,
  saveChatSession,
  truncateChatAtUserItem,
} from '../../src/lib/chats/store';
import type { ChatMessage } from '../../src/lib/providers/types';
import type { UIItem } from '../../src/sidepanel/components/chatItems';

const mem = new Map<string, unknown>();

beforeEach(() => {
  mem.clear();
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: vi.fn(async (keys?: string | string[]) => {
          const list = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : [...mem.keys()];
          const out: Record<string, unknown> = {};
          for (const k of list) if (mem.has(k)) out[k] = mem.get(k);
          return out;
        }),
        set: vi.fn(async (obj: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(obj)) mem.set(k, structuredClone(v));
        }),
        remove: vi.fn(async (keys: string | string[]) => {
          const list = typeof keys === 'string' ? [keys] : keys;
          for (const k of list) mem.delete(k);
        }),
      },
    },
  });
});

describe('persistent chat store (src/lib/chats/store.ts)', () => {
  it('saves, lists, loads and deletes sessions in chrome.storage.local', async () => {
    const items: UIItem[] = [
      { id: 1, kind: 'user', text: '이 페이지 요약해줘', attachments: [], tab: 'T1', historyIndex: 0 },
      { id: 2, kind: 'assistant', text: '요약입니다.' },
    ];
    const history: ChatMessage[] = [
      { role: 'user', content: 'User request: 이 페이지 요약해줘' },
      { role: 'assistant', content: '요약입니다.' },
    ];
    const saved = await saveChatSession({ items, history, model: 'Ollama · qwen3' }, 1000);
    expect(saved.title).toBe('이 페이지 요약해줘');
    expect((saved.items[0] as Extract<UIItem, { kind: 'user' }>).tab).toBeUndefined();

    const list = await listChatSessions();
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe(saved.id);
    expect(list[0].model).toBe('Ollama · qwen3');

    const loaded = await loadChatSession(saved.id);
    expect(loaded?.items).toEqual(saved.items);
    expect(loaded?.history).toEqual(saved.history);

    const afterDelete = await deleteChatSession(saved.id);
    expect(afterDelete).toEqual([]);
    expect(await loadChatSession(saved.id)).toBeNull();
  });

  it('masks secrets in history tool arguments and UI items, and never stores secrets or images', () => {
    const items: UIItem[] = [
      { id: 1, kind: 'user', text: '비밀번호 s3cr3tPass 로 로그인해줘', attachments: [], historyIndex: 0 },
      { id: 2, kind: 'tool', label: '입력: s3cr3tPass', status: 'ok', detail: 'Typed s3cr3tPass' },
      { id: 3, kind: 'assistant', text: '진행 중...', streaming: true },
      { id: 4, kind: 'assistant', text: '완료: s3cr3tPass' },
    ];
    const history: ChatMessage[] = [
      { role: 'user', content: '로그인해줘', images: ['data:image/jpeg;base64,AAAA'] },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'type', arguments: { ref: 2, text: 's3cr3tPass' } }] },
      { role: 'tool', toolCallId: 'c1', name: 'type', content: 'Typed s3cr3tPass', images: ['data:image/jpeg;base64,BBBB'] },
    ];
    const prepared = prepareSessionForSave({ items, history, secrets: new Set(['s3cr3tPass']) }, 2000);
    const serialized = JSON.stringify(prepared);
    expect(serialized).not.toContain('s3cr3tPass');
    expect(serialized).not.toContain('data:image/jpeg');
    expect((prepared as unknown as Record<string, unknown>).secrets).toBeUndefined();
    expect(prepared.items.some((it) => it.kind === 'assistant' && it.streaming)).toBe(false);
    expect(prepared.history[0].content).toMatch(/\(screenshot (removed|omitted)/);
    expect((prepared.history[1] as Extract<ChatMessage, { role: 'assistant' }>).toolCalls?.[0].arguments.text).toBe('••••');
    expect(prepared.history[2].content).toContain('(screenshot omitted when saved)');
  });

  it('caps saved chats at MAX_SAVED_CHATS and evicts the oldest session keys', async () => {
    const ids: string[] = [];
    for (let i = 0; i < MAX_SAVED_CHATS + 5; i++) {
      const s = await saveChatSession(
        {
          id: `s_${i}`,
          items: [{ id: 1, kind: 'user', text: `Chat ${i}`, attachments: [], historyIndex: 0 }],
          history: [{ role: 'user', content: `Chat ${i}` }],
        },
        1000 + i,
      );
      ids.push(s.id);
    }
    const index = await listChatSessions();
    expect(index).toHaveLength(MAX_SAVED_CHATS);
    expect(index[0].id).toBe(`s_${MAX_SAVED_CHATS + 4}`);
    // Oldest 5 were evicted from storage.
    for (let i = 0; i < 5; i++) {
      expect(mem.has(chatItemKey(ids[i]))).toBe(false);
    }
    expect(mem.has(CHATS_INDEX_KEY)).toBe(true);
  });

  it('truncates items and history at the recorded historyIndex (and falls back when absent)', () => {
    const items: UIItem[] = [
      { id: 1, kind: 'user', text: 'first', attachments: [], historyIndex: 0 },
      { id: 2, kind: 'assistant', text: 'reply 1' },
      { id: 3, kind: 'user', text: 'second', attachments: [], historyIndex: 2 },
      { id: 4, kind: 'tool', label: 'click', status: 'ok' },
      { id: 5, kind: 'assistant', text: 'reply 2' },
    ];
    const history: ChatMessage[] = [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'reply 1' },
      { role: 'user', content: 'second' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'click', arguments: { ref: 1 } }] },
      { role: 'tool', toolCallId: 'c1', name: 'click', content: 'ok' },
      { role: 'assistant', content: 'reply 2' },
    ];

    const cut = truncateChatAtUserItem(items, history, 3);
    expect(cut?.text).toBe('second');
    expect(cut?.items.map((x) => x.id)).toEqual([1, 2]);
    expect(cut?.history).toHaveLength(2);

    // Fallback when historyIndex is absent
    const legacyItems = items.map((it) => (it.kind === 'user' ? { ...it, historyIndex: undefined } : it));
    const cutLegacy = truncateChatAtUserItem(legacyItems, history, 3);
    expect(cutLegacy?.history).toHaveLength(2);
  });

  it('closes dangling tool calls, settles running tools, masks numeric secrets & URLs, and strips snapshots/keepImages', () => {
    const items: UIItem[] = [
      { id: 1, kind: 'user', text: 'go', url: 'https://example.com/?pin=987654', attachments: [], historyIndex: 0 },
      { id: 2, kind: 'tool', label: 'typing', status: 'running' },
    ];
    const history: ChatMessage[] = [
      { role: 'user', content: '<page_snapshot>[1] input</page_snapshot>\ngo', images: ['data:image/png;base64,ZZZ'], keepImages: true },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c_open', name: 'type', arguments: { ref: 1, text: 987654 } }] },
    ];
    const prepared = prepareSessionForSave({ items, history, secrets: new Set(['987654']) }, 3000);
    const json = JSON.stringify(prepared);
    expect(json).not.toContain('987654');
    expect(json).not.toContain('data:image/png');
    expect(json).not.toContain('<page_snapshot>');
    expect((prepared.items[1] as Extract<UIItem, { kind: 'tool' }>).status).toBe('error');
    // Dangling tool call gets a closing tool message
    expect(prepared.history).toHaveLength(3);
    expect(prepared.history[2]).toMatchObject({ role: 'tool', toolCallId: 'c_open' });
  });
});
