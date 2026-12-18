import { beforeEach, describe, expect, it, vi } from 'vitest';

interface FakeSession {
  data: Record<string, unknown>;
}

/** A chrome.storage.session that keeps what is set, as the real one does while the browser runs. */
const store: FakeSession = { data: {} };
vi.stubGlobal('chrome', {
  storage: {
    session: {
      get: async (keys: string | string[] | null) => {
        if (keys === null) return structuredClone(store.data);
        const wanted = [keys].flat();
        return structuredClone(Object.fromEntries(Object.entries(store.data).filter(([k]) => wanted.includes(k))));
      },
      set: async (items: Record<string, unknown>) => {
        store.data = { ...store.data, ...structuredClone(items) };
      },
      remove: async (keys: string | string[]) => {
        const drop = new Set([keys].flat());
        store.data = Object.fromEntries(Object.entries(store.data).filter(([k]) => !drop.has(k)));
      },
    },
  },
});

const ui = await import('../../src/sidepanel/sessions/ui-state');
type SessionRef = import('../../src/sidepanel/sessions/ui-state').SessionRef;
type SessionUiState = import('../../src/sidepanel/sessions/ui-state').SessionUiState;

const chatA: SessionRef = { kind: 'chat', conversationId: 'conv-1', viewId: 'v1' };
const chatB: SessionRef = { kind: 'chat', conversationId: 'conv-1', viewId: 'v2' };
const cli: SessionRef = { kind: 'cli', sessionId: 'sess-9' };

beforeEach(() => {
  store.data = {};
});

describe('uiStateKey', () => {
  it('keys a chat by conversation and view, and a CLI by its helper session id', () => {
    expect(ui.uiStateKey(chatA)).toBe('ui:chat:conv-1:v1');
    expect(ui.uiStateKey(chatB)).not.toBe(ui.uiStateKey(chatA));
    expect(ui.uiStateKey(cli)).toBe('ui:cli:sess-9');
  });

  it('cannot make two refs collide with a colon in an id', () => {
    const a = ui.uiStateKey({ kind: 'chat', conversationId: 'a:b', viewId: 'c' });
    const b = ui.uiStateKey({ kind: 'chat', conversationId: 'a', viewId: 'b:c' });
    expect(a).not.toBe(b);
  });

  it('refuses empty and over-long ids', () => {
    expect(ui.uiStateKey({ kind: 'cli', sessionId: '' })).toBeNull();
    expect(ui.uiStateKey({ kind: 'chat', conversationId: 'x', viewId: '' })).toBeNull();
    expect(ui.uiStateKey({ kind: 'cli', sessionId: 'x'.repeat(201) })).toBeNull();
  });
});

describe('parseUiState', () => {
  const good = { version: 1, draft: 'hi', view: 'raw' };

  it('accepts a valid entry', () => {
    expect(ui.parseUiState(good)).toEqual({ draft: 'hi', view: 'raw' });
  });

  it('keeps only draft and view, whatever else the entry carries', () => {
    const parsed = ui.parseUiState({ ...good, photos: ['data:image/png;base64,AAAA'], scroll: 40 });
    expect(parsed).toEqual({ draft: 'hi', view: 'raw' });
  });

  it.each([
    ['null', null],
    ['a string', 'x'],
    ['an array', [good]],
    ['no version', { draft: 'a', view: 'chat' }],
    ['another version', { ...good, version: 2 }],
    ['a draft that is not text', { ...good, draft: 5 }],
    ['a draft over the cap', { ...good, draft: 'x'.repeat(ui.MAX_DRAFT_CHARS + 1) }],
    ['an unknown view', { ...good, view: 'terminal' }],
    ['no view', { version: 1, draft: 'a' }],
  ])('ignores %s', (_name, raw) => {
    expect(ui.parseUiState(raw)).toBeNull();
  });
});

describe('save and load', () => {
  it('gives the default state when nothing is saved', async () => {
    expect(await ui.loadUiState(chatA)).toEqual({ draft: '', view: 'chat' });
  });

  it('brings back the draft and view mode of each session separately', async () => {
    await ui.saveUiState(chatA, { draft: 'one', view: 'chat' });
    await ui.saveUiState(chatB, { draft: 'two', view: 'chat' });
    await ui.saveUiState(cli, { draft: 'three', view: 'raw' });
    expect(await ui.loadUiState(chatA)).toEqual({ draft: 'one', view: 'chat' });
    expect(await ui.loadUiState(chatB)).toEqual({ draft: 'two', view: 'chat' });
    expect(await ui.loadUiState(cli)).toEqual({ draft: 'three', view: 'raw' });
  });

  it('stores only the version, draft and view; photos never reach storage', async () => {
    const withPhotos = { draft: 'look', view: 'chat', photos: ['data:image/png;base64,AAAA'] } as SessionUiState;
    await ui.saveUiState(chatA, withPhotos);
    expect(store.data['ui:chat:conv-1:v1']).toEqual({ version: 1, draft: 'look', view: 'chat' });
    expect(JSON.stringify(store.data)).not.toContain('base64');
  });

  it('cuts a draft to the cap when saving', async () => {
    await ui.saveUiState(cli, { draft: 'x'.repeat(ui.MAX_DRAFT_CHARS + 500), view: 'chat' });
    expect((await ui.loadUiState(cli)).draft).toHaveLength(ui.MAX_DRAFT_CHARS);
  });

  it('removes the entry when the state is back to the default', async () => {
    await ui.saveUiState(chatA, { draft: 'one', view: 'raw' });
    await ui.saveUiState(chatA, { draft: '', view: 'chat' });
    expect(store.data).toEqual({});
  });

  it('keeps a view mode with no draft', async () => {
    await ui.saveUiState(cli, { draft: '', view: 'raw' });
    expect(await ui.loadUiState(cli)).toEqual({ draft: '', view: 'raw' });
  });

  it('does not split a surrogate pair when cutting', async () => {
    const draft = `${'x'.repeat(ui.MAX_DRAFT_CHARS - 1)}😀tail`;
    await ui.saveUiState(cli, { draft, view: 'chat' });
    const saved = (await ui.loadUiState(cli)).draft;
    expect(saved).toBe('x'.repeat(ui.MAX_DRAFT_CHARS - 1));
    expect(saved.charCodeAt(saved.length - 1)).toBe(120);
  });

  it('keeps a pair that ends exactly at the cap', async () => {
    const draft = `${'x'.repeat(ui.MAX_DRAFT_CHARS - 2)}😀more`;
    await ui.saveUiState(cli, { draft, view: 'chat' });
    const saved = (await ui.loadUiState(cli)).draft;
    expect(saved).toHaveLength(ui.MAX_DRAFT_CHARS);
    expect(saved.endsWith('😀')).toBe(true);
  });

  it('does not change the state it is given', async () => {
    const state = Object.freeze({ draft: 'x'.repeat(ui.MAX_DRAFT_CHARS + 1), view: 'raw' as const });
    await ui.saveUiState(cli, state);
    expect(state.draft).toHaveLength(ui.MAX_DRAFT_CHARS + 1);
  });

  it('ignores a bad entry in storage and gives the default', async () => {
    store.data['ui:cli:sess-9'] = { version: 1, draft: { nope: true }, view: 'raw' };
    expect(await ui.loadUiState(cli)).toEqual({ draft: '', view: 'chat' });
  });

  it('does nothing for a ref without a usable id', async () => {
    const bad: SessionRef = { kind: 'cli', sessionId: '' };
    await ui.saveUiState(bad, { draft: 'x', view: 'raw' });
    expect(store.data).toEqual({});
    expect(await ui.loadUiState(bad)).toEqual({ draft: '', view: 'chat' });
  });
});

describe('ending sessions', () => {
  it('drops the entry of a session that ends, and only that one', async () => {
    await ui.saveUiState(chatA, { draft: 'a', view: 'chat' });
    await ui.saveUiState(cli, { draft: 'c', view: 'raw' });
    await ui.dropUiState(cli);
    expect(Object.keys(store.data)).toEqual(['ui:chat:conv-1:v1']);
  });

  it('sweeps entries of sessions that are no longer live, and leaves other keys alone', async () => {
    await ui.saveUiState(chatA, { draft: 'a', view: 'chat' });
    await ui.saveUiState(chatB, { draft: 'b', view: 'chat' });
    await ui.saveUiState(cli, { draft: 'c', view: 'raw' });
    store.data['ui:junk'] = 'x';
    store.data['chat:window:1'] = { keep: true };
    await ui.dropEndedUiStates([chatA]);
    expect(Object.keys(store.data).sort()).toEqual(['chat:window:1', 'ui:chat:conv-1:v1']);
  });

  it('tells listeners which entries were dropped, until they stop listening', async () => {
    const seen: string[] = [];
    const stop = ui.onUiStateDropped((key) => seen.push(key));
    await ui.dropUiState(cli);
    await ui.dropEndedUiStates([]);
    store.data['ui:cli:old'] = { version: 1, draft: 'x', view: 'chat' };
    await ui.dropEndedUiStates([]);
    stop();
    await ui.dropUiState(chatA);
    expect(seen).toEqual(['ui:cli:sess-9', 'ui:cli:old']);
  });

  it('sweeps everything when no session is live', async () => {
    await ui.saveUiState(cli, { draft: 'c', view: 'raw' });
    await ui.dropEndedUiStates([]);
    expect(store.data).toEqual({});
  });
});
