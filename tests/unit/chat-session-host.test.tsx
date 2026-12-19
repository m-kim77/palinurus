// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PanelLanes } from '../../src/sidepanel/lanes';
import type { ChatViews } from '../../src/sidepanel/sessions/chat-views';
import type { Settings } from '../../src/lib/settings';

// Several conversation tabs in the Chat top tab (session-screen §2, §8; workspaces §3.1): one
// useChat and one Chat per view, each in its own lane, with its own saved chat and draft, and the
// panel as it was while the session screen is off.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class Ev<A extends unknown[]> {
  private fns = new Set<(...a: A) => void>();
  addListener = (f: (...a: A) => void) => void this.fns.add(f);
  removeListener = (f: (...a: A) => void) => void this.fns.delete(f);
  hasListener = (f: (...a: A) => void) => this.fns.has(f);
  fire = (...a: A) => [...this.fns].forEach((f) => f(...a));
}

const events = {
  onUpdated: new Ev<[number, object]>(),
  onRemoved: new Ev<[number]>(),
  onReplaced: new Ev<[number, number]>(),
  onActivated: new Ev<[{ tabId: number }]>(),
  onCreated: new Ev<[object]>(),
  onMoved: new Ev<[number]>(),
  onAttached: new Ev<[number]>(),
  onDetached: new Ev<[number]>(),
};
const open = new Map<number, chrome.tabs.Tab>();
const session = new Map<string, unknown>();
const local = new Map<string, unknown>();
/** The panel opened as a page in tab 100 (as the e2e tests open it). */
const PANEL_TAB = 100;

const area = (m: Map<string, unknown>) => ({
  get: async (key: string | string[] | null) =>
    key == null ? Object.fromEntries(m) : Object.fromEntries([key].flat().filter((k) => m.has(k)).map((k) => [k, m.get(k)])),
  set: async (o: Record<string, unknown>) => void Object.entries(o).forEach(([k, v]) => m.set(k, v)),
  remove: async (k: string | string[]) => void [k].flat().forEach((x) => m.delete(x)),
});
const tab = (id: number) => ({ id, title: `Tab ${id}`, url: `https://t${id}.test/`, windowId: 1, index: id }) as chrome.tabs.Tab;
vi.stubGlobal('chrome', {
  runtime: { id: 'ext', connect: () => ({ onDisconnect: new Ev(), postMessage: () => {}, disconnect: () => {} }), onMessage: new Ev() },
  debugger: { onEvent: new Ev(), onDetach: new Ev(), sendCommand: async () => ({}) },
  windows: { getCurrent: async () => ({ id: 1 }), getAll: async () => [{ id: 1 }], onFocusChanged: new Ev() },
  storage: { session: area(session), local: area(local), onChanged: new Ev() },
  tabs: {
    get: async (id: number) => {
      const t = open.get(id);
      if (!t) throw new Error(`No tab with id: ${id}`);
      return t;
    },
    getCurrent: async () => ({ id: PANEL_TAB }),
    query: async (q: { active?: boolean }) => (q?.active ? [open.get(1)].filter(Boolean) : [...open.values()]),
    create: async () => ({ id: 999 }),
    remove: async () => undefined,
    update: async (id: number) => open.get(id),
    ...events,
  },
});

const { setLang } = await import('../../src/lib/i18n');
const { usePanelLanes } = await import('../../src/sidepanel/lanes');
const { useChatViews } = await import('../../src/sidepanel/sessions/chat-views');
const { ChatSessionHost } = await import('../../src/sidepanel/sessions/ChatSessionHost');
const { chatKey, chatViewsKey, dropClosedChats, dropSurfaceChats, nextViewId, parseChatViews } = await import('../../src/lib/chat-session');
const { CHAT_VERSION } = await import('../../src/sidepanel/components/chatStore');
const { DEFAULT_SETTINGS } = await import('../../src/lib/settings');
const { chatViewGroupBases } = await import('../../src/lib/lane');
const { uiStateKey } = await import('../../src/sidepanel/sessions/ui-state');

setLang('en');

const SURFACE = { kind: 'tab' as const, id: PANEL_TAB };
const draftKey = (view: string) => uiStateKey({ kind: 'chat', conversationId: `tab:${PANEL_TAB}`, viewId: view })!;

const provider = (id: string, name: string) => ({ id, name, kind: 'openai' as const, baseUrl: 'https://llm.test/v1', model: `${name}-model` });
const OFF: Settings = { ...DEFAULT_SETTINGS, sessionScreen: false, providers: [provider('p1', 'gemma')], activeProviderId: 'p1' };
const ON: Settings = { ...OFF, sessionScreen: true };

let probe: { views: ChatViews; lanes: PanelLanes } | undefined;
function Panel({ settings }: { settings: Settings }) {
  const lanes = usePanelLanes();
  const views = useChatViews();
  probe = { views, lanes };
  return (
    <ChatSessionHost
      views={views}
      lanes={lanes}
      enabled={!!settings.sessionScreen}
      active
      settings={settings}
      saveSettings={async () => {}}
      folders={[]}
      reloadFolders={async () => {}}
      openSettings={() => {}}
    />
  );
}

let host: HTMLDivElement;
let root: Root;
const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};
const run = async (f: () => void = () => {}) => {
  await act(async () => {
    f();
    await flush();
  });
};
/** Waits out the save throttle (250 ms) of the chat and the draft. */
const saved = () => act(() => new Promise<void>((r) => setTimeout(r, 300)));

async function mount(settings: Settings) {
  history.replaceState({}, '', '/');
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await run(() => root.render(<Panel settings={settings} />));
  await run();
  await run();
  return () => probe!;
}
const rerender = (settings: Settings) => run(() => root.render(<Panel settings={settings} />));
function unmount() {
  act(() => root.unmount());
  host.remove();
}

const viewEl = (view: string) => host.querySelector<HTMLElement>(`[data-testid=chat-view-${view}]`);
const inputOf = (view: string) => viewEl(view)!.querySelector<HTMLTextAreaElement>('[data-testid=chat-input]')!;
async function type(view: string, text: string) {
  const el = inputOf(view);
  await run(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const click = (testId: string) => run(() => host.querySelector<HTMLElement>(`[data-testid=${testId}]`)!.click());

/** A chat the panel saved for a view before it was closed. */
function savedChat(view: string, text: string, ids: number[]) {
  session.set(chatKey(SURFACE, view), {
    version: CHAT_VERSION,
    items: [{ id: 1, kind: 'user', text, attachments: [] }],
    history: [{ role: 'user', content: text }],
    lastTabId: null,
    aliases: [],
    scope: { ids, by: 'user' },
    secrets: [],
  });
}

beforeEach(() => {
  open.clear();
  session.clear();
  local.clear();
  for (const id of [1, 2, 5, 6, 7, PANEL_TAB]) open.set(id, tab(id));
});
afterEach(() => {
  if (host?.isConnected) unmount();
  probe = undefined;
});

describe('with the session screen off', () => {
  it('is the panel as it was: one view in one chat lane, no switcher, the panel’s own saved chat, no draft kept', async () => {
    savedChat('v1', 'hello one', [5]);
    savedChat('v2', 'hello two', [6]);
    session.set(chatViewsKey(SURFACE), ['v1', 'v2']);
    const p = await mount(OFF);
    expect(p().views.list()).toEqual(['v1']);
    expect(host.querySelectorAll('[data-testid^=chat-view-v]')).toHaveLength(1);
    expect(host.querySelector('[data-testid=chat-view-switcher]')).toBeNull();
    expect(viewEl('v1')!.textContent).toContain('hello one');
    expect(host.textContent).not.toContain('hello two');
    const chats = p().lanes.store.list({ live: true }).filter((l) => l.kind === 'chat');
    expect(chats).toHaveLength(1);
    expect(chats[0].owner).toMatchObject({ view: 'v1' });
    expect(p().lanes.store.tabsOf(chats[0].id)).toEqual([5]);
    await type('v1', 'not kept');
    expect(inputOf('v1').value).toBe('not kept');
    await saved();
    expect(session.has(draftKey('v1'))).toBe(false);
    // Nothing of the other views is touched.
    expect(session.get(chatViewsKey(SURFACE))).toEqual(['v1', 'v2']);
  });
});

describe('with the session screen on', () => {
  it('each view gets its own saved chat back, in a lane of its own with its own tabs', async () => {
    savedChat('v1', 'hello one', [5]);
    savedChat('v2', 'hello two', [6]);
    session.set(chatViewsKey(SURFACE), ['v1', 'v2']);
    const p = await mount(ON);
    await run();
    expect(p().views.list()).toEqual(['v1', 'v2']);
    expect(viewEl('v1')!.textContent).toContain('hello one');
    expect(viewEl('v2')!.textContent).toContain('hello two');
    expect(viewEl('v1')!.textContent).not.toContain('hello two');
    const [one, two] = [p().views.get('v1')!, p().views.get('v2')!];
    expect(one.lane.id).not.toBe(two.lane.id);
    expect(one.target.scopeIds).toEqual([5]);
    expect(two.target.scopeIds).toEqual([6]);
    const store = p().lanes.store;
    expect(store.get(two.lane.id)?.owner).toMatchObject({ kind: 'chat', view: 'v2' });
    expect(store.ownerOf(6)).toBe(two.lane.id);
    // The first view's tabs are the chat's own group; the other's are a group of their own.
    expect(chatViewGroupBases(store, one.lane.id)).toEqual([expect.objectContaining({ id: two.lane.id, tabIds: [6] })]);
    // The shown one is the first; the other is mounted but hidden.
    expect(viewEl('v1')!.style.display).toBe('contents');
    expect(viewEl('v2')!.style.display).toBe('none');
  });

  it('saves each view under its own key', async () => {
    const p = await mount({ ...ON, providers: [] });
    await click('session-add');
    expect(p().views.list()).toEqual(['v1', 'v2']);
    expect(p().views.shown).toBe('v2');
    // No model: the send is refused, which the view's chat shows (and keeps).
    await run(() => void p().views.get('v2')!.chat.send('only in two', []));
    await run(() => void p().views.get('v2')!.target.setScope([6], 'user'));
    await run(() => void p().views.get('v1')!.target.setScope([5], 'user'));
    await saved();
    expect(session.get(chatKey(SURFACE, 'v2'))).toMatchObject({ scope: { ids: [6] }, items: [expect.objectContaining({ kind: 'error' })] });
    // The first view has nothing to keep: its key holds nothing of the second's.
    expect(session.get(chatKey(SURFACE, 'v1'))).toBeUndefined();
    expect(session.get(chatViewsKey(SURFACE))).toEqual(['v1', 'v2']);
  });

  it('does not overwrite the saved view list before the restore has finished', async () => {
    session.set(chatViewsKey(SURFACE), ['v1', 'v2']);
    const store = chrome.storage.session as unknown as { get: (k: string | string[] | null) => Promise<Record<string, unknown>> };
    const real = store.get;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    store.get = async (k) => {
      if (k === chatViewsKey(SURFACE)) await gate;
      return real(k);
    };
    try {
      const p = await mount(ON);
      await saved();
      // The first render's ['v1'] was not stored over the saved list.
      expect(session.get(chatViewsKey(SURFACE))).toEqual(['v1', 'v2']);
      release();
      await run();
      await run();
      expect(p().views.list()).toEqual(['v1', 'v2']);
      expect(session.get(chatViewsKey(SURFACE))).toEqual(['v1', 'v2']);
    } finally {
      store.get = real;
    }
  });

  it('two quick clicks on ＋ make two views, each with its own id', async () => {
    const p = await mount({ ...ON, providers: [] });
    await run(() => {
      const add = host.querySelector<HTMLElement>('[data-testid=session-add]')!;
      add.click();
      add.click();
    });
    await run();
    expect(p().views.list()).toEqual(['v1', 'v2', 'v3']);
  });

  it('two quick clicks on ＋ keep their order when the first one’s cleanup is slower', async () => {
    const p = await mount({ ...ON, providers: [] });
    const remove = chrome.storage.session.remove.bind(chrome.storage.session);
    const slowKey = chatKey(SURFACE, 'v2');
    vi.spyOn(chrome.storage.session, 'remove').mockImplementation(async (k: string | string[]) => {
      if ([k].flat().includes(slowKey)) await new Promise((r) => setTimeout(r, 30));
      return remove(k);
    });
    await run(() => {
      const add = host.querySelector<HTMLElement>('[data-testid=session-add]')!;
      add.click();
      add.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 80));
    });
    await run();
    expect(p().views.list()).toEqual(['v1', 'v2', 'v3']);
    expect(p().views.shown).toBe('v3');
    vi.restoreAllMocks();
  });

  it('a hidden view keeps its draft, its chat and its tabs while another is shown, and its draft comes back after a reopen', async () => {
    const p = await mount(ON);
    await click('session-add');
    await type('v2', 'draft two');
    await run(() => void p().views.get('v2')!.target.setScope([6], 'user'));
    await click('session-tab-v1');
    expect(p().views.shown).toBe('v1');
    await type('v1', 'draft one');
    expect(viewEl('v2')!.style.display).toBe('none');
    expect(inputOf('v2').value).toBe('draft two');
    expect(inputOf('v1').value).toBe('draft one');
    expect(p().views.get('v2')!.target.scopeIds).toEqual([6]);
    await saved();
    expect(session.get(draftKey('v2'))).toMatchObject({ draft: 'draft two' });
    expect(session.get(draftKey('v1'))).toMatchObject({ draft: 'draft one' });

    // Reopened: the views and their drafts come back (session-screen §8).
    unmount();
    const again = await mount(ON);
    await run();
    expect(again().views.list()).toEqual(['v1', 'v2']);
    expect(inputOf('v1').value).toBe('draft one');
    expect(inputOf('v2').value).toBe('draft two');
  });

  it('closing a view ends its lane, lets go of its tabs and forgets its chat and draft', async () => {
    const p = await mount({ ...ON, providers: [] });
    await click('session-add');
    const lane = p().views.get('v2')!.lane.id;
    await run(() => void p().views.get('v2')!.target.setScope([6], 'user'));
    await run(() => void p().views.get('v2')!.chat.send('x', []));
    await type('v2', 'gone');
    await saved();
    expect(session.has(chatKey(SURFACE, 'v2'))).toBe(true);
    await click('session-tab-close-v2');
    await run();
    expect(p().views.list()).toEqual(['v1']);
    expect(viewEl('v2')).toBeNull();
    expect(p().lanes.store.get(lane)).toBeUndefined();
    expect(p().lanes.store.ownerOf(6)).toBeUndefined();
    expect(session.has(chatKey(SURFACE, 'v2'))).toBe(false);
    expect(session.has(draftKey('v2'))).toBe(false);
    // A new view does not reuse the closed one's id while the panel lives.
    await click('session-add');
    expect(p().views.list()).toEqual(['v1', 'v3']);
  });

  it('a draft typed just before closing is not written back under the closed view’s key', async () => {
    const p = await mount(ON);
    await click('session-add');
    await type('v2', 'typed a moment ago');
    await click('session-tab-close-v2');
    await saved();
    expect(p().views.list()).toEqual(['v1']);
    expect(session.has(draftKey('v2'))).toBe(false);
  });

  it('a running conversation keeps its tab: its ✕ is disabled and says why, and closes once it stops', async () => {
    const realFetch = globalThis.fetch;
    // An answer that never comes, but ends when the run is stopped.
    globalThis.fetch = ((_: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))))) as typeof fetch;
    try {
      const p = await mount(ON);
      await click('session-add');
      await run(() => void p().views.get('v2')!.chat.send('x', []));
      expect(p().views.get('v2')!.chat.running).toBe(true);
      const x = () => host.querySelector<HTMLButtonElement>('[data-testid=session-tab-close-v2]')!;
      expect(x().disabled).toBe(true);
      expect(x().title).toContain('Stop it first');
      await run(() => void p().views.get('v2')!.chat.stop());
      expect(x().disabled).toBe(false);
      await click('session-tab-close-v2');
      expect(p().views.list()).toEqual(['v1']);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('a view the user closes right after a change does not bring its chat back', async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (() => new Promise(() => {})) as typeof fetch;
    try {
      const p = await mount(ON);
      await click('session-add');
      await run(() => void p().views.get('v2')!.target.setScope([6], 'user'));
      await run(() => void p().views.get('v2')!.chat.stop());
      await click('session-tab-close-v2');
      await saved();
      expect(p().views.list()).toEqual(['v1']);
      expect(session.has(chatKey(SURFACE, 'v2'))).toBe(false);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('the first view cannot be closed, so a reopen shows what was left', async () => {
    const p = await mount(ON);
    expect(host.querySelector('[data-testid=session-tab-close-v1]')).toBeNull();
    expect(p().views.remove('v1')).toBe(false);
    await click('session-add');
    await click('session-tab-v1');
    expect(host.querySelector('[data-testid=session-tab-close-v1]')).toBeNull();
    expect(p().views.list()).toEqual(['v1', 'v2']);
  });

  it('text typed before the saved draft is back is kept after it', async () => {
    session.set(draftKey('v1'), { version: 1, draft: 'saved', view: 'chat' });
    const origGet = chrome.storage.session.get;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // The draft's load is held back; the saved view list and other reads pass.
    chrome.storage.session.get = (async (key: string | string[] | null) => {
      if (typeof key === 'string' && key.startsWith('ui:')) await gate;
      return origGet(key as never);
    }) as unknown as typeof origGet;
    try {
      await mount(ON);
      await type('v1', 'early');
      expect(inputOf('v1').value).toBe('early');
      release();
      await run();
      await run();
      expect(inputOf('v1').value).toBe('saved\nearly');
    } finally {
      chrome.storage.session.get = origGet;
    }
  });

  it('turning the screen off keeps a running view reachable and closes it once it has stopped', async () => {
    const realFetch = globalThis.fetch;
    // A request that ends only when the run is stopped.
    globalThis.fetch = ((_url: unknown, init?: RequestInit) =>
      new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))))) as typeof fetch;
    try {
      const p = await mount(ON);
      await click('session-add');
      await run(() => void p().views.get('v2')!.target.setScope([6], 'user'));
      await run(() => void p().views.get('v2')!.chat.send('go', []));
      expect(p().views.get('v2')!.chat.running).toBe(true);
      await saved();
      await rerender(OFF);
      await run();
      // Still mounted and reachable through the switcher; no new view can be added.
      expect(p().views.list()).toEqual(['v1', 'v2']);
      expect(host.querySelector('[data-testid=chat-view-switcher]')).not.toBeNull();
      expect(host.querySelector('[data-testid=session-add]')).toBeNull();
      await click('session-tab-v1');
      await click('session-tab-v2');
      expect(p().views.shown).toBe('v2');
      await run(() => p().views.get('v2')!.chat.stop());
      await run();
      await run();
      expect(p().views.list()).toEqual(['v1']);
      expect(p().views.shown).toBe('v1');
      expect(host.querySelector('[data-testid=chat-view-switcher]')).toBeNull();
      // The end of the chat (the stop notice, written just before the view closed) is kept for when the screen is on again.
      const items = (session.get(chatKey(SURFACE, 'v2')) as { items: { kind: string }[] }).items;
      expect(items.at(-1)).toMatchObject({ kind: 'info' });
      expect(items.some((x) => x.kind === 'user')).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('a hidden view stops listening for tab changes; only the shown one does', async () => {
    const listeners = () => (events.onCreated as unknown as { fns: Set<unknown> }).fns.size;
    const p = await mount(ON);
    const single = listeners();
    await click('session-add');
    expect(listeners()).toBe(single);
    await click('session-tab-v1');
    expect(listeners()).toBe(single);
    expect(p().views.list()).toEqual(['v1', 'v2']);
  });

  it('switching the screen off leaves the first view only; its chats stay saved for later', async () => {
    savedChat('v2', 'hello two', [6]);
    session.set(chatViewsKey(SURFACE), ['v1', 'v2']);
    const p = await mount(ON);
    await run();
    expect(p().views.list()).toEqual(['v1', 'v2']);
    await rerender(OFF);
    expect(p().views.list()).toEqual(['v1']);
    expect(p().views.shown).toBe('v1');
    expect(p().lanes.store.list({ live: true }).filter((l) => l.kind === 'chat')).toHaveLength(1);
    expect(session.has(chatKey(SURFACE, 'v2'))).toBe(true);
  });
});

describe('the tab picker', () => {
  it('shows another lane’s tab as that lane’s and does not offer it; a pick refused meanwhile says so and is no pick', async () => {
    const p = await mount(OFF);
    const store = p().lanes.store;
    const s = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' }).id;
    await run(() => {
      store.claim(s, 7);
      p().lanes.changed();
    });
    // The tab list loads after a short delay.
    await saved();
    const option = (id: number) => host.querySelector<HTMLOptionElement>(`[data-testid=target-select] option[value="${id}"]`)!;
    expect(option(7).disabled).toBe(true);
    expect(option(7).textContent).toContain('in Claude Code ①');
    expect(option(6).disabled).toBe(false);
    // Taken after the list was drawn: the pick is refused.
    await run(() => void store.claim(s, 6));
    await run(() => {
      const select = host.querySelector<HTMLSelectElement>('[data-testid=target-select]')!;
      select.value = '6';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(host.querySelector('[data-testid=pick-note]')?.textContent).toContain('Claude Code ① works in this tab');
    const v1 = p().views.get('v1')!;
    expect(v1.target.scopeIds).toEqual([]);
    expect(v1.target.takePicks()).toEqual([]);
    expect(store.ownerOf(6)).toBe(s);
  });
});

describe('the chat lane’s name', () => {
  it('follows the model when the settings load or change', async () => {
    const p = await mount(OFF);
    const lane = () => p().lanes.store.get(p().views.get('v1')!.lane.id)!;
    expect(lane().name).toBe('gemma ①');
    await rerender({ ...OFF, providers: [provider('p1', 'gemma'), provider('p2', 'qwen')], activeProviderId: 'p2' });
    expect(lane().name).toBe('qwen ①');
    expect(lane().client).toBe('qwen');
  });

  it('two views on one model are ① and ②', async () => {
    const p = await mount(ON);
    await click('session-add');
    const name = (v: string) => p().lanes.store.get(p().views.get(v)!.lane.id)!.name;
    expect([name('v1'), name('v2')]).toEqual(['gemma ①', 'gemma ②']);
  });
});

describe('chat-session keys', () => {
  it('the first view keeps the panel’s old key; the others add their id', () => {
    expect(chatKey(SURFACE)).toBe('chat:tab:100');
    expect(chatKey(SURFACE, 'v1')).toBe('chat:tab:100');
    expect(chatKey(SURFACE, 'v2')).toBe('chat:tab:100:v2');
    expect(parseChatViews(['v3', 'x', 'v3', 7])).toEqual(['v1', 'v3']);
    expect(nextViewId(['v1', 'v4'])).toBe('v5');
    expect(nextViewId(['v1'], 6)).toBe('v7');
  });

  it('a closed panel’s chats, view list and drafts are swept; an open one’s stay', async () => {
    const closed = { kind: 'window' as const, id: 9 };
    for (const s of [SURFACE, closed]) {
      session.set(chatKey(s), 1);
      session.set(chatKey(s, 'v2'), 2);
      session.set(chatViewsKey(s), ['v1', 'v2']);
    }
    session.set(draftKey('v2'), { version: 1, draft: 'x', view: 'chat' });
    session.set(uiStateKey({ kind: 'chat', conversationId: 'window:9', viewId: 'v2' })!, { version: 1, draft: 'y', view: 'chat' });
    session.set(uiStateKey({ kind: 'cli', sessionId: 's1' })!, { version: 1, draft: 'z', view: 'raw' });
    await dropClosedChats();
    expect([...session.keys()].sort()).toEqual([chatKey(SURFACE), chatKey(SURFACE, 'v2'), chatViewsKey(SURFACE), draftKey('v2'), 'ui:cli:s1'].sort());
    await dropSurfaceChats(SURFACE);
    expect([...session.keys()]).toEqual(['ui:cli:s1']);
  });
});
