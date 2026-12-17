// @vitest-environment happy-dom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LaneStore } from '../../src/lib/lane';
import type { TargetTab } from '../../src/sidepanel/hooks';
import type { ChatState } from '../../src/sidepanel/components/useChat';
import type { ChatLane } from '../../src/sidepanel/chat-lane-tabs';
import type { PanelLanes } from '../../src/sidepanel/lanes';

// The direct chat in its own lane (workspaces §3.1, §4), wired as App wires it: the panel's lane
// store, the chat's lane, its lane-backed target and useChat.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class Ev<A extends unknown[]> {
  private fns = new Set<(...a: A) => void>();
  addListener = (f: (...a: A) => void) => void this.fns.add(f);
  removeListener = (f: (...a: A) => void) => void this.fns.delete(f);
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
};
const open = new Map<number, chrome.tabs.Tab>();
let active = 1;
const session = new Map<string, unknown>();
const local = new Map<string, unknown>();
/** The panel opened as a page in tab 100 (as the e2e tests open it). */
const PANEL_TAB = 100;

const area = (m: Map<string, unknown>) => ({
  get: async (key: string | null) => (key == null ? Object.fromEntries(m) : m.has(key) ? { [key]: m.get(key) } : {}),
  set: async (o: Record<string, unknown>) => void Object.entries(o).forEach(([k, v]) => m.set(k, v)),
  remove: async (k: string | string[]) => void [k].flat().forEach((x) => m.delete(x)),
});
const tab = (id: number) => ({ id, title: `Tab ${id}`, url: `https://t${id}.test/`, windowId: 1, index: id }) as chrome.tabs.Tab;
vi.stubGlobal('chrome', {
  runtime: { id: 'ext', connect: () => ({ onDisconnect: new Ev(), postMessage: () => {}, disconnect: () => {} }) },
  debugger: { onEvent: new Ev(), onDetach: new Ev(), sendCommand: async () => ({}) },
  windows: { getCurrent: async () => ({ id: 1 }), getAll: async () => [{ id: 1 }] },
  storage: { session: area(session), local: area(local), onChanged: new Ev() },
  tabs: {
    get: async (id: number) => {
      const t = open.get(id);
      if (!t) throw new Error(`No tab with id: ${id}`);
      return t;
    },
    getCurrent: async () => ({ id: PANEL_TAB }),
    query: async () => [open.get(active)].filter(Boolean),
    create: async () => {
      const id = 50 + open.size;
      open.set(id, tab(id));
      return { id };
    },
    remove: async () => undefined,
    ...events,
  },
});

const { usePanelLanes } = await import('../../src/sidepanel/lanes');
const { useLaneTarget } = await import('../../src/sidepanel/lane-target');
const { useChatLane } = await import('../../src/sidepanel/chat-lane-tabs');
const { useChat } = await import('../../src/sidepanel/components/useChat');
const { laneRunTabs } = await import('../../src/sidepanel/bridge-lane');
const { laneGroupBases } = await import('../../src/lib/lane');
const { chatKey } = await import('../../src/lib/chat-session');
const { CHAT_VERSION } = await import('../../src/sidepanel/components/chatStore');

interface Panel {
  lanes: PanelLanes;
  lane: ChatLane;
  target: TargetTab;
  chat: ChatState;
}
let latest: Panel | undefined;

function ChatPanel() {
  const lanes = usePanelLanes();
  const lane = useChatLane(lanes, 'gemma');
  const target = useLaneTarget(lanes, lane.id, { pinned: lane.pinned });
  const chat = useChat(null, target, [], lane);
  latest = { lanes, lane, target, chat };
  return null;
}

let host: HTMLDivElement;
let root: Root;
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
const run = async (f: () => void = () => {}) => {
  await act(async () => {
    f();
    await flush();
  });
};

async function mount(search = ''): Promise<() => Panel> {
  history.replaceState({}, '', `/${search}`);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await run(() => root.render(<ChatPanel />));
  await run();
  return () => latest!;
}

const store = (p: Panel): LaneStore => p.lanes.store;
const mcp = (p: Panel, s = 's1') => store(p).open({ kind: 'mcp', session: s, client: 'Claude Code' }).id;

/** A chat this panel saved before it was closed, with these tabs in its scope. */
function savedChat(ids: number[], by: 'user' | 'chat') {
  session.set(chatKey({ kind: 'tab', id: PANEL_TAB }), {
    version: CHAT_VERSION,
    items: [{ id: 1, kind: 'user', text: 'hello' }],
    history: [{ role: 'user', content: 'hello' }],
    lastTabId: null,
    aliases: [],
    scope: { ids, by },
    secrets: [],
  });
}

beforeEach(() => {
  open.clear();
  session.clear();
  local.clear();
  for (const id of [1, 2, 3, 5, 6, 7, PANEL_TAB]) open.set(id, tab(id));
  active = 1;
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  latest = undefined;
});

describe('the chat lane', () => {
  it('exists as soon as the panel does: one live chat lane for the panel’s conversation tab, idle, waiting for nothing', async () => {
    const p = await mount();
    const lane = store(p()).get(p().lane.id);
    expect(lane).toMatchObject({ kind: 'chat', owner: { kind: 'chat', view: 'v1' }, client: 'gemma', activity: 'idle', awaitingTab: false, done: false });
    expect(store(p()).list({ live: true }).filter((l) => l.kind === 'chat')).toHaveLength(1);
    expect(p().target.scopeIds).toEqual([]);
  });

  it('owns the chat’s tabs: a pick is the lane’s, and the chat’s group (not a lane group of its own) shows them', async () => {
    const p = await mount();
    await run(() => void p().target.pickTab(5));
    expect(store(p()).ownerOf(5)).toBe(p().lane.id);
    expect(p().target.scopeIds).toEqual([5]);
    expect(p().lanes.tabs).toEqual([5]);
    // The chat's tabs keep the chat's own group and label; MCP lanes get theirs.
    expect(laneGroupBases(store(p()))).toEqual([]);
    await run(() => p().target.setScope([], 'user'));
    expect(store(p()).ownerOf(5)).toBeUndefined();
  });

  it('a session cannot take a running chat’s tab: its first call starts in a new tab', async () => {
    // The user views the chat's tab too, so neither the pick nor the view is free.
    active = 5;
    const p = await mount();
    await run(() => void p().target.pickTab(5));
    // As useChat marks it the moment a run takes the lock.
    store(p()).setActivity(p().lane.id, 'running');
    const s = mcp(p());
    const start = await laneRunTabs(p().lanes, s, () => p().target);
    expect(start).toMatchObject({ opened: expect.any(Number) });
    expect(store(p()).ownerOf(5)).toBe(p().lane.id);
    expect(p().target.scopeIds).toEqual([5]);
  });

  it('a paused chat or one waiting for the user keeps its tab too', async () => {
    const p = await mount();
    await run(() => void p().target.pickTab(5));
    store(p()).setActivity(p().lane.id, 'paused');
    const s = mcp(p());
    await laneRunTabs(p().lanes, s, () => p().target);
    expect(store(p()).ownerOf(5)).toBe(p().lane.id);
  });

  it('the first session takes the idle chat’s tab: it moves between the lanes, and the chat waits for nothing', async () => {
    const p = await mount();
    await run(() => void p().target.pickTab(5));
    const s = mcp(p());
    let start: Awaited<ReturnType<typeof laneRunTabs>> | undefined;
    await run(async () => void (start = await laneRunTabs(p().lanes, s, () => p().target)));
    expect(start).toEqual({ ids: [5], current: 5 });
    expect(store(p()).ownerOf(5)).toBe(s);
    expect(p().target.scopeIds).toEqual([]);
    expect(p().target.lockLost).toBe(false);
    expect(store(p()).get(p().lane.id)?.awaitingTab).toBe(false);
  });

  it('a second session does not take the idle chat’s tab', async () => {
    active = 5;
    const p = await mount();
    const first = mcp(p(), 's1');
    store(p()).claim(first, 2);
    await run(() => void p().target.pickTab(5));
    const second = mcp(p(), 's2');
    const start = await laneRunTabs(p().lanes, second, () => p().target);
    expect(start).toMatchObject({ opened: expect.any(Number) });
    expect(store(p()).ownerOf(5)).toBe(p().lane.id);
  });

  it('a chat at work that loses its last tab waits for one; an idle chat does not', async () => {
    const p = await mount();
    await run(() => void p().target.setScope([5], 'chat'));
    store(p()).setActivity(p().lane.id, 'running');
    await run(() => {
      open.delete(5);
      events.onRemoved.fire(5);
    });
    expect(store(p()).get(p().lane.id)?.awaitingTab).toBe(true);
    expect(p().target.lockLost).toBe(true);
    store(p()).setActivity(p().lane.id, 'idle');
    await run(() => void p().target.setScope([6], 'chat'));
    expect(store(p()).get(p().lane.id)?.awaitingTab).toBe(false);
    await run(() => {
      open.delete(6);
      events.onRemoved.fire(6);
    });
    expect(store(p()).get(p().lane.id)?.awaitingTab).toBe(false);
  });
});

describe('New chat', () => {
  it('lets go of the tab the chat took by itself; the lane stays', async () => {
    const p = await mount();
    const lane = p().lane.id;
    await run(() => void p().target.setScope([1], 'chat'));
    await run(() => p().chat.reset());
    expect(p().lane.id).toBe(lane);
    expect(p().target.scopeIds).toEqual([]);
    expect(store(p()).ownerOf(1)).toBeUndefined();
  });

  it('keeps the tabs the user picked, still the lane’s', async () => {
    const p = await mount();
    await run(() => void p().target.pickTab(5));
    await run(() => void p().target.pickTab(6));
    await run(() => p().chat.reset());
    expect(p().target.scopeIds).toEqual([5, 6]);
    expect(store(p()).tabsOf(p().lane.id)).toEqual([5, 6]);
  });

  it('starts without waiting for a tab, even after the last chat lost its tab while working', async () => {
    const p = await mount();
    await run(() => void p().target.setScope([5], 'chat'));
    store(p()).setActivity(p().lane.id, 'running');
    await run(() => {
      open.delete(5);
      events.onRemoved.fire(5);
    });
    store(p()).setActivity(p().lane.id, 'idle');
    await run(() => p().chat.reset());
    expect(store(p()).get(p().lane.id)?.awaitingTab).toBe(false);
  });
});

describe('a restored conversation', () => {
  it('gets its saved tabs back in its lane, as chosen before', async () => {
    savedChat([5, 6], 'chat');
    const p = await mount();
    expect(p().chat.items.map((x) => x.kind)).toContain('user');
    expect(p().target.scopeIds).toEqual([5, 6]);
    expect(p().target.scopeBy).toBe('chat');
    expect(store(p()).tabsOf(p().lane.id)).toEqual([5, 6]);
  });

  it('does not claim a saved tab closed since', async () => {
    savedChat([5, 9], 'user');
    const p = await mount();
    expect(p().target.scopeIds).toEqual([5]);
    expect(store(p()).ownerOf(9)).toBeUndefined();
  });

  it('a saved tab another lane has meanwhile is left out', async () => {
    savedChat([5, 6], 'user');
    // A first render before the saved chat is back: an MCP session takes tab 6 then.
    history.replaceState({}, '', '/');
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    act(() => root.render(<ChatPanel />));
    const s = store(latest!).open({ kind: 'mcp', session: 's1', client: 'Claude Code' }).id;
    store(latest!).claim(s, 6);
    await run();
    await run();
    expect(latest!.target.scopeIds).toEqual([5]);
    expect(store(latest!).ownerOf(6)).toBe(s);
  });
});

describe('?tabId=', () => {
  it('starts the chat lane with that tab, ahead of the saved tabs', async () => {
    savedChat([5], 'user');
    const p = await mount('?tabId=7');
    expect(p().target.scopeIds).toEqual([7]);
    expect(store(p()).ownerOf(7)).toBe(p().lane.id);
    expect(store(p()).ownerOf(5)).toBeUndefined();
  });

  it('a tab id that names no open tab is not claimed, and the saved tabs are not restored either', async () => {
    savedChat([5], 'user');
    const p = await mount('?tabId=999999');
    expect(p().target.scopeIds).toEqual([]);
    expect(store(p()).ownerOf(999999)).toBeUndefined();
    expect(store(p()).ownerOf(5)).toBeUndefined();
    expect(p().target.tab?.id).toBe(1);
  });

  it('a tab id another lane took before the check is not taken from it', async () => {
    history.replaceState({}, '', '/?tabId=7');
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    act(() => root.render(<ChatPanel />));
    const s = store(latest!).open({ kind: 'mcp', session: 's1', client: 'Claude Code' }).id;
    store(latest!).claim(s, 7);
    await run();
    expect(latest!.target.scopeIds).toEqual([]);
    expect(store(latest!).ownerOf(7)).toBe(s);
  });
});

describe('a new lane id', () => {
  let switchTo: (lane: string) => void = () => {};
  let probe: { lanes: PanelLanes; target: TargetTab; first: string } | undefined;

  function Switcher() {
    const lanes = usePanelLanes();
    const [first] = useState(() => lanes.store.ensureChat('a', 'v1', 'gemma').id);
    const [lane, setLane] = useState(first);
    switchTo = setLane;
    probe = { lanes, target: useLaneTarget(lanes, lane), first };
    return null;
  }

  it('starts over: the new lane’s tabs, chosen by the user, no lost-tab notice, no picks', async () => {
    history.replaceState({}, '', '/');
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await run(() => root.render(<Switcher />));
    const p = () => probe!;
    const other = p().lanes.store.ensureChat('b', 'v2', 'gemma').id;
    p().lanes.store.claim(other, 3);
    // A pick of the other lane's tab counts as a pick here; then the chat's last tab closes.
    await run(() => void p().target.pickTab(3));
    await run(() => void p().target.setScope([5], 'chat'));
    await run(() => {
      open.delete(5);
      events.onRemoved.fire(5);
    });
    expect(p().target.scopeBy).toBe('chat');
    expect(p().target.lockLost).toBe(true);
    await run(() => switchTo(other));
    expect(p().target.scopeIds).toEqual([3]);
    expect(p().target.scopeBy).toBe('user');
    expect(p().target.lockLost).toBe(false);
    expect(p().target.takePicks()).toEqual([]);
    // Its callbacks act on the new lane.
    await run(() => void p().target.pickTab(2));
    expect(p().lanes.store.tabsOf(other)).toEqual([3, 2]);
    expect(p().lanes.store.tabsOf(p().first)).toEqual([]);
    expect(p().target.takePicks()).toEqual([2]);
  });
});
