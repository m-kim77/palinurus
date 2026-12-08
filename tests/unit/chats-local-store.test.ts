import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chatItemKey,
  CHATS_INDEX_KEY,
  deleteChatSession,
  DETAIL_CHARS,
  listChatSessions,
  loadChatSession,
  MAX_CHAT_BYTES,
  MAX_SAVED_CHATS,
  prepareSessionForSave,
  saveChatSession,
  truncateChatAtUserItem,
} from '../../src/lib/chats/store';
import { sessionActiveSecrets } from '../../src/lib/vault/store';
import type { ChatMessage } from '../../src/lib/providers/types';
import type { UIItem } from '../../src/sidepanel/components/chatItems';

const mem = new Map<string, unknown>();

beforeEach(() => {
  mem.clear();
  sessionActiveSecrets.clear();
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

  it('strips snapshots from tool item detail, trims long detail/tool messages, and trims web_content', () => {
    const bigDetail = `<page_snapshot>HUGE SNAPSHOT</page_snapshot>\n${'a'.repeat(DETAIL_CHARS + 500)}`;
    const bigPageText = `Page text (0-12000 of 12000 chars):\n${'b'.repeat(12_000)}`;
    const bigWeb = `Web page: Docs\nURL: https://example.com\n<web_content>\n${'w'.repeat(7000)}\n</web_content>`;
    const items: UIItem[] = [
      { id: 1, kind: 'user', text: 'read', attachments: [], historyIndex: 0 },
      { id: 2, kind: 'tool', label: 'get_page_text', status: 'ok', detail: bigDetail },
    ];
    const history: ChatMessage[] = [
      { role: 'user', content: 'read' },
      { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'get_page_text', arguments: {} }, { id: 't2', name: 'web_search', arguments: { url: 'https://example.com' } }] },
      { role: 'tool', toolCallId: 't1', name: 'get_page_text', content: bigPageText },
      { role: 'tool', toolCallId: 't2', name: 'web_search', content: bigWeb },
    ];

    const prepared = prepareSessionForSave({ items, history }, 4000);
    const toolItem = prepared.items[1] as Extract<UIItem, { kind: 'tool' }>;
    expect(toolItem.detail).not.toContain('<page_snapshot>');
    expect(toolItem.detail).not.toContain('HUGE SNAPSHOT');
    expect((toolItem.detail ?? '').length).toBeLessThanOrEqual(DETAIL_CHARS + 60);

    const t1 = prepared.history[2];
    const t2 = prepared.history[3];
    expect(t1.content.length).toBeLessThan(3000);
    expect(t2.content.length).toBeLessThan(3000);
    expect(MAX_CHAT_BYTES).toBeGreaterThan(0);
  });

  it('shrinks oldest tool contents first when a session exceeds maxBytes', () => {
    const items: UIItem[] = [
      { id: 1, kind: 'user', text: 'go', attachments: [], historyIndex: 0 },
      { id: 2, kind: 'tool', label: 'old_tool', status: 'ok', detail: `OLD_MARKER_${'x'.repeat(3000)}` },
      { id: 3, kind: 'tool', label: 'new_tool', status: 'ok', detail: `NEW_MARKER_${'y'.repeat(1200)}` },
    ];
    const history: ChatMessage[] = [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'get_page_text', arguments: {} }, { id: 'c2', name: 'get_page_text', arguments: {} }] },
      { role: 'tool', toolCallId: 'c1', name: 'get_page_text', content: `OLD_HIST_${'x'.repeat(1800)}` },
      { role: 'tool', toolCallId: 'c2', name: 'get_page_text', content: `NEW_HIST_${'y'.repeat(1000)}` },
    ];

    const limit = 4000;
    const prepared = prepareSessionForSave({ items, history }, 5000, limit);
    const size = new TextEncoder().encode(JSON.stringify(prepared)).length;
    expect(size).toBeLessThanOrEqual(limit);
    const oldItem = prepared.items[1] as Extract<UIItem, { kind: 'tool' }>;
    const newItem = prepared.items[2] as Extract<UIItem, { kind: 'tool' }>;
    // Older tool detail was shrunk before the newer one
    expect((oldItem.detail ?? '').length).toBeLessThan((newItem.detail ?? '').length);
    expect(newItem.detail).toContain('NEW_MARKER_');
  });

  it('masks expanded secret variants and sessionActiveSecrets when saving', () => {
    const secret = 'p"w\\&123';
    sessionActiveSecrets.add(secret);
    const jsonEscaped = JSON.stringify(secret).slice(1, -1);
    const urlEncoded = encodeURIComponent(secret);
    const items: UIItem[] = [
      { id: 1, kind: 'user', text: 'login', attachments: [], historyIndex: 0 },
      { id: 2, kind: 'tool', label: 'inspect', status: 'ok', detail: `json=${jsonEscaped} url=${urlEncoded} html=p&quot;w\\&amp;123` },
    ];
    const history: ChatMessage[] = [
      { role: 'user', content: 'login' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'inspect_request', arguments: {} }] },
      { role: 'tool', toolCallId: 'c1', name: 'inspect_request', content: `body={"v":"${jsonEscaped}"}&raw=${urlEncoded}` },
    ];

    const prepared = prepareSessionForSave({ items, history }, 6000);
    const serialized = JSON.stringify(prepared);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain(jsonEscaped);
    expect(serialized).not.toContain(urlEncoded);
    expect(serialized).not.toContain('p&quot;w\\&amp;123');
    expect(serialized).toContain('••••');
  });

  it('serializes concurrent saveChatSession and deleteChatSession calls so index updates do not clobber each other', async () => {
    // Capture read before async delay so unserialized concurrent saves race and overwrite each other.
    const origGet = (chrome.storage.local.get as ReturnType<typeof vi.fn>).getMockImplementation() as (keys?: string | string[]) => Promise<Record<string, unknown>>;
    (chrome.storage.local.get as ReturnType<typeof vi.fn>).mockImplementation(async (keys?: string | string[]) => {
      const snap = structuredClone(await origGet(keys));
      await new Promise((r) => setTimeout(r, 15));
      return snap;
    });

    await Promise.all([
      saveChatSession({ id: 'c1', items: [{ id: 1, kind: 'user', text: 'one', attachments: [], historyIndex: 0 }], history: [{ role: 'user', content: 'one' }] }, 1001),
      saveChatSession({ id: 'c2', items: [{ id: 1, kind: 'user', text: 'two', attachments: [], historyIndex: 0 }], history: [{ role: 'user', content: 'two' }] }, 1002),
      saveChatSession({ id: 'c3', items: [{ id: 1, kind: 'user', text: 'three', attachments: [], historyIndex: 0 }], history: [{ role: 'user', content: 'three' }] }, 1003),
    ]);

    const list = await listChatSessions();
    expect(list.map((s) => s.id).sort()).toEqual(['c1', 'c2', 'c3']);
  });

  it('rejects corrupted stored sessions when loading (validates item and message shapes)', async () => {
    mem.set(chatItemKey('bad1'), {
      id: 'bad1',
      title: 'Bad',
      createdAt: 1,
      updatedAt: 1,
      messageCount: 1,
      items: [{ id: 'not-a-number', kind: 'bogus' }],
      history: [{ role: 'user', content: 'ok' }],
    });
    mem.set(chatItemKey('bad2'), {
      id: 'bad2',
      title: 'Bad2',
      createdAt: 1,
      updatedAt: 1,
      messageCount: 1,
      items: [{ id: 1, kind: 'user', text: 'ok', attachments: [] }],
      history: [{ role: 'alien', content: 123 }],
    });
    expect(await loadChatSession('bad1')).toBeNull();
    expect(await loadChatSession('bad2')).toBeNull();
  });

  it('does not resurrect a deleted chat when saving an existing session (id + createdAt) and uses navigator.locks when available', async () => {
    const lockNames: string[] = [];
    vi.stubGlobal('navigator', {
      locks: {
        request: vi.fn(async (name: string, cb: () => Promise<unknown>) => {
          lockNames.push(name);
          return await cb();
        }),
      },
    });
    try {
      const saved = await saveChatSession(
        {
          items: [{ id: 1, kind: 'user', text: 'hello', attachments: [], historyIndex: 0 }],
          history: [{ role: 'user', content: 'hello' }],
        },
        1000,
      );
      await deleteChatSession(saved.id);
      expect(await listChatSessions()).toEqual([]);

      await expect(
        saveChatSession(
          {
            id: saved.id,
            createdAt: saved.createdAt,
            items: [
              { id: 1, kind: 'user', text: 'hello', attachments: [], historyIndex: 0 },
              { id: 2, kind: 'assistant', text: 'late reply' },
            ],
            history: [
              { role: 'user', content: 'hello' },
              { role: 'assistant', content: 'late reply' },
            ],
          },
          2000,
        ),
      ).rejects.toThrow(/deleted/i);

      expect(await listChatSessions()).toEqual([]);
      expect(await loadChatSession(saved.id)).toBeNull();
      expect(lockNames.length).toBeGreaterThanOrEqual(3);
      expect(new Set(lockNames).size).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('enforces maxBytes by dropping oldest whole turns while preserving tool_use/tool_result pairs, and throws when a single turn still exceeds the cap (A2)', async () => {
    const items: UIItem[] = [
      { id: 1, kind: 'user', text: `TURN1_${'a'.repeat(1200)}`, attachments: [], historyIndex: 0 },
      { id: 2, kind: 'assistant', text: `REPLY1_${'b'.repeat(1200)}` },
      { id: 3, kind: 'user', text: `TURN2_${'c'.repeat(1200)}`, attachments: [], historyIndex: 4 },
      { id: 4, kind: 'assistant', text: `REPLY2_${'d'.repeat(1200)}` },
      { id: 5, kind: 'user', text: 'TURN3_SHORT', attachments: [], historyIndex: 8 },
      { id: 6, kind: 'assistant', text: 'REPLY3_SHORT' },
    ];
    const history: ChatMessage[] = [
      { role: 'user', content: `TURN1_${'a'.repeat(1200)}` },
      { role: 'assistant', content: '', toolCalls: [{ id: 'tc1', name: 'click', arguments: { ref: 1 } }] },
      { role: 'tool', toolCallId: 'tc1', name: 'click', content: 'ok1' },
      { role: 'assistant', content: `REPLY1_${'b'.repeat(1200)}` },
      { role: 'user', content: `TURN2_${'c'.repeat(1200)}` },
      { role: 'assistant', content: '', toolCalls: [{ id: 'tc2', name: 'click', arguments: { ref: 2 } }] },
      { role: 'tool', toolCallId: 'tc2', name: 'click', content: 'ok2' },
      { role: 'assistant', content: `REPLY2_${'d'.repeat(1200)}` },
      { role: 'user', content: 'TURN3_SHORT' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'tc3', name: 'click', arguments: { ref: 3 } }] },
      { role: 'tool', toolCallId: 'tc3', name: 'click', content: 'ok3' },
      { role: 'assistant', content: 'REPLY3_SHORT' },
    ];

    const limit = 2500;
    const prepared = prepareSessionForSave({ items, history }, 7000, limit);
    const size = new TextEncoder().encode(JSON.stringify(prepared)).length;
    expect(size).toBeLessThanOrEqual(limit);
    // Latest turn kept, oldest turn dropped (title still keeps the original conversation title)
    expect(JSON.stringify(prepared.items)).toContain('TURN3_SHORT');
    expect(JSON.stringify(prepared.items)).not.toContain('TURN1_');
    expect(JSON.stringify(prepared.history)).not.toContain('TURN1_');
    // No orphaned tool results and every toolCall has its matching tool result
    expect(prepared.history[0]?.role).toBe('user');
    for (let i = 0; i < prepared.history.length; i++) {
      const m = prepared.history[i];
      if (m.role === 'tool') {
        expect(i).toBeGreaterThan(0);
      }
      if (m.role === 'assistant' && m.toolCalls?.length) {
        const next = prepared.history[i + 1];
        expect(next?.role).toBe('tool');
        if (next?.role === 'tool') expect(next.toolCallId).toBe(m.toolCalls[0].id);
      }
    }
    const firstUserItem = prepared.items.find((it) => it.kind === 'user');
    expect(firstUserItem?.kind === 'user' ? firstUserItem.historyIndex : -1).toBe(0);

    // Single turn that cannot fit within maxBytes must throw a clear size-limit error
    const giantItems: UIItem[] = [
      { id: 1, kind: 'user', text: 'x'.repeat(5000), attachments: [], historyIndex: 0 },
      { id: 2, kind: 'assistant', text: 'y'.repeat(5000) },
    ];
    const giantHistory: ChatMessage[] = [
      { role: 'user', content: 'x'.repeat(5000) },
      { role: 'assistant', content: 'y'.repeat(5000) },
    ];
    expect(() => prepareSessionForSave({ items: giantItems, history: giantHistory }, 7001, 1000)).toThrow(/size|limit/i);
  });
});
