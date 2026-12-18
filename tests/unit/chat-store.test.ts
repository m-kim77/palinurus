import { describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../../src/lib/providers/types';
import type { UIItem } from '../../src/sidepanel/components/chatItems';

/** Session storage, open windows and open tabs as the sweep sees them. */
const world = { session: {} as Record<string, unknown>, windows: [] as number[], tabs: [] as number[] };
vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
  tabs: {
    onCreated: { addListener: () => {} },
    get: async (id: number) => {
      if (!world.tabs.includes(id)) throw new Error(`No tab with id: ${id}.`);
      return { id };
    },
  },
  windows: { getAll: async () => world.windows.map((id) => ({ id })) },
  storage: {
    session: {
      get: async () => ({ ...world.session }),
      remove: async (keys: string | string[]) => {
        const drop = new Set([keys].flat());
        world.session = Object.fromEntries(Object.entries(world.session).filter(([k]) => !drop.has(k)));
      },
    },
  },
});
const { setLang } = await import('../../src/lib/i18n');
const { packChat, parseSavedChat, restoreChat, CHAT_VERSION, DETAIL_CHARS } = await import('../../src/sidepanel/components/chatStore');
const { chatKey, dropClosedChats } = await import('../../src/lib/chat-session');
type ChatSnapshot = import('../../src/sidepanel/components/chatStore').ChatSnapshot;

setLang('en');

const snap = (n: number) => `<page_snapshot>\n[1] button "Page ${n}"\n</page_snapshot>`;

function chat(over: Partial<ChatSnapshot> = {}): ChatSnapshot {
  return {
    items: [
      { id: 1, kind: 'user', text: 'Log in', attachments: [], url: 'https://example.com/', tab: 'T1' },
      { id: 2, kind: 'tool', label: 'Click "Log in"', status: 'ok', detail: 'clicked', ms: 120 },
      { id: 3, kind: 'assistant', text: 'Logged in.' },
    ],
    history: [
      { role: 'user', content: `Current page:\n${snap(1)}\nUser request: Log in` },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'click', arguments: { ref: 1 } }] },
      { role: 'tool', toolCallId: 'c1', name: 'click', content: `Clicked.\n${snap(2)}` },
      { role: 'assistant', content: 'Logged in.' },
    ],
    lastTabId: 7,
    aliases: [[7, 1]],
    scope: { ids: [7], by: 'chat' },
    secrets: [],
    ...over,
  };
}

/** What storage hands back: a JSON copy. */
const stored = (v: unknown) => JSON.parse(JSON.stringify(v));

describe('saving a chat', () => {
  it('keeps the conversation, its tabs and the values to mask', () => {
    const saved = packChat(chat({ secrets: ['hunter2'] }))!;
    expect(saved.version).toBe(CHAT_VERSION);
    expect(saved.items.map((x) => x.kind)).toEqual(['user', 'tool', 'assistant']);
    expect(saved.lastTabId).toBe(7);
    expect(saved.aliases).toEqual([[7, 1]]);
    expect(saved.scope).toEqual({ ids: [7], by: 'chat' });
    expect(saved.secrets).toEqual(['hunter2']);
  });

  it('drops older page snapshots from the history, as every request to the model does', () => {
    const saved = packChat(chat())!;
    expect(saved.history[0].content).not.toContain('Page 1');
    expect(saved.history[2].content).toContain('Page 2');
  });

  it('cuts long action output and leaves the live chat untouched', () => {
    const live = chat();
    const long = 'x'.repeat(DETAIL_CHARS * 3);
    live.items[1] = { ...live.items[1], detail: long } as UIItem;
    const saved = packChat(live)!;
    const detail = (saved.items[1] as Extract<UIItem, { kind: 'tool' }>).detail!;
    expect(detail.length).toBeLessThan(DETAIL_CHARS + 100);
    expect(detail).toMatch(/trimmed/);
    expect((live.items[1] as Extract<UIItem, { kind: 'tool' }>).detail).toBe(long);
    expect(live.history[0].content).toContain('Page 1');
  });

  it('drops screenshots and shortens output when the chat would not fit, and gives up when even that is too big', () => {
    const shot = `data:image/png;base64,${'A'.repeat(50_000)}`;
    const live = chat();
    live.history = [...live.history, { role: 'tool', toolCallId: 'c2', name: 'screenshot', content: 'Screenshot.', images: [shot] }];
    const roomy = packChat(live)!;
    expect(roomy.history.at(-1)).toMatchObject({ images: [shot] });

    const tight = packChat(live, 20_000)!;
    expect(tight.history.some((m) => 'images' in m && m.images?.length)).toBe(false);

    expect(packChat(chat({ items: [{ id: 1, kind: 'assistant', text: 'y'.repeat(30_000) }] }), 20_000)).toBeNull();
  });

  it('remembers where an unfinished request started', () => {
    expect(packChat(chat({ runFrom: 4 }))!.runFrom).toBe(4);
    expect(packChat(chat())!.runFrom).toBeUndefined();
  });

  it('is kept per window for the side panel, and per tab for the panel opened as a page', () => {
    const keys = [chatKey({ kind: 'window', id: 3 }), chatKey({ kind: 'window', id: 4 }), chatKey({ kind: 'tab', id: 3 })];
    expect(new Set(keys).size).toBe(3);
  });

  it('drops the chats of closed windows and tabs, and nothing else', async () => {
    world.windows = [1];
    world.tabs = [5];
    world.session = {
      [chatKey({ kind: 'window', id: 1 })]: 'open window',
      [chatKey({ kind: 'window', id: 2 })]: 'closed window',
      [chatKey({ kind: 'tab', id: 5 })]: 'open tab',
      [chatKey({ kind: 'tab', id: 6 })]: 'closed tab',
      translateTabs: {},
      pendingPrompt: 'hi',
    };
    await dropClosedChats();
    expect(Object.keys(world.session).sort()).toEqual([chatKey({ kind: 'tab', id: 5 }), chatKey({ kind: 'window', id: 1 }), 'pendingPrompt', 'translateTabs'].sort());
  });
});

describe('reading a saved chat back', () => {
  it('returns what was saved', () => {
    const saved = stored(packChat(chat()));
    expect(parseSavedChat(saved)).toEqual(saved);
  });

  it('starts fresh from anything else', () => {
    for (const bad of [undefined, null, 'x', 42, {}, { version: 999, items: [], history: [] }, { ...stored(packChat(chat())), items: 'oops' }, { ...stored(packChat(chat())), history: [{ role: 'robot', content: 'x' }] }]) {
      expect(parseSavedChat(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe('restoring a chat', () => {
  it('puts a finished chat back as it was', () => {
    const saved = parseSavedChat(stored(packChat(chat())))!;
    const back = restoreChat(saved);
    expect(back.items).toEqual(saved.items);
    expect(back.history).toEqual(saved.history);
    expect(back.interrupted).toBe(false);
  });

  it('closes the actions a run left open when the panel closed, and says how to go on', () => {
    const live = chat({
      items: [
        { id: 1, kind: 'user', text: 'Log in', attachments: [] },
        { id: 2, kind: 'tool', label: 'Click "Log in"', status: 'running' },
      ],
      history: [
        { role: 'user', content: 'User request: Log in' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            { id: 'c1', name: 'click', arguments: { ref: 1 } },
            { id: 'c2', name: 'wait', arguments: {} },
          ],
        },
        { role: 'tool', toolCallId: 'c1', name: 'click', content: 'Clicked.' },
      ],
      runFrom: 0,
    });
    const back = restoreChat(parseSavedChat(stored(packChat(live)))!);
    expect(back.interrupted).toBe(true);
    // Every tool call has its result, so the next request is a valid conversation for every API.
    const results = back.history.filter((m): m is Extract<ChatMessage, { role: 'tool' }> => m.role === 'tool');
    expect(results.map((m) => m.toolCallId)).toEqual(['c1', 'c2']);
    expect(results[1].content).toMatch(/panel was closed/);
    expect(back.items[1]).toMatchObject({ kind: 'tool', status: 'error' });
    const note = back.items.at(-1)!;
    expect(note).toMatchObject({ kind: 'info' });
    expect(note.id).toBeGreaterThan(2);
    expect((note as { text: string }).text).toMatch(/continue/);
  });

  it('writes a planned request that never reached the history into it, with the plan so far', () => {
    const live = chat({
      items: [
        { id: 1, kind: 'user', text: 'Log in, then open the orders', attachments: [] },
        {
          id: 2,
          kind: 'plan',
          steps: [
            { text: 'Log in', status: 'done', note: 'Welcome shown' },
            { text: 'Open the orders', status: 'running' },
          ],
        },
      ],
      history: [],
      runFrom: 0,
    });
    const back = restoreChat(parseSavedChat(stored(packChat(live)))!);
    expect(back.history).toHaveLength(1);
    expect(back.history[0].role).toBe('user');
    expect(back.history[0].content).toContain('User request: Log in, then open the orders');
    expect(back.history[0].content).toMatch(/\[done\] Log in/);
    expect(back.history[0].content).toMatch(/panel was closed/);
    expect(back.items[1]).toMatchObject({ kind: 'plan', steps: [{ status: 'done' }, { status: 'pending' }] });
  });

  it('adds nothing for a request whose turn is already in the history', () => {
    const live = chat({ items: [{ id: 1, kind: 'user', text: 'Hi', attachments: [] }], history: [{ role: 'user', content: 'User request: Hi' }], runFrom: 0 });
    const back = restoreChat(parseSavedChat(stored(packChat(live)))!);
    expect(back.history).toEqual([{ role: 'user', content: 'User request: Hi' }]);
  });
});

describe('the session screen\'s chat items are kept (model divider, instructions, answer header and statistics)', () => {
  const items: UIItem[] = [
    { id: 1, kind: 'user', text: 'Compare prices', attachments: [] },
    { id: 2, kind: 'assistant', text: 'Done', model: { name: 'OpenAI', model: 'gpt-x', local: false }, stats: { promptTokens: 1000, outputTokens: 200, tokPerSec: 30 } },
    { id: 3, kind: 'divider', model: { name: 'Ollama', model: 'qwen3:14b', local: true } },
    { id: 4, kind: 'guidance', mode: 'add', text: 'also mobile', state: 'applied' },
    { id: 5, kind: 'guidance', mode: 'change', text: 'only prices', state: 'pending' },
  ];

  it('are valid in a saved chat, and an instruction still pending when the chat is stored is marked as not delivered', async () => {
    const { prepareSessionForSave, isValidStoredItem } = await import('../../src/lib/chats/store');
    const saved = prepareSessionForSave({ items, history: [{ role: 'user', content: 'x' }] });
    expect(saved.items.every(isValidStoredItem)).toBe(true);
    expect(saved.items.slice(1, 4)).toEqual(items.slice(1, 4));
    expect(saved.items[4]).toMatchObject({ kind: 'guidance', state: 'discarded' });
    expect(isValidStoredItem({ id: 6, kind: 'divider', model: {} })).toBe(false);
    expect(isValidStoredItem({ id: 6, kind: 'guidance', mode: 'later', text: 'x', state: 'pending' })).toBe(false);
  });

  it('come back from the panel\'s session storage, with an instruction that was waiting marked as not delivered', () => {
    // The panel was closed while the run went (runFrom): what was waiting is not delivered to anything.
    const restored = restoreChat(parseSavedChat(stored(packChat(chat({ items, runFrom: 0 }))))!);
    expect(restored.items.slice(0, 4)).toEqual(items.slice(0, 4));
    expect(restored.items[4]).toMatchObject({ kind: 'guidance', state: 'discarded' });
  });
});
