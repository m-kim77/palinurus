// @vitest-environment happy-dom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LaneStore } from '../../src/lib/lane';
import type { TargetTab } from '../../src/sidepanel/hooks';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class Ev<A extends unknown[]> {
  private fns = new Set<(...a: A) => void>();
  addListener = (f: (...a: A) => void) => void this.fns.add(f);
  removeListener = (f: (...a: A) => void) => void this.fns.delete(f);
  fire = (...a: A) => [...this.fns].forEach((f) => f(...a));
}

const events = {
  onUpdated: new Ev<[number, { status?: string; title?: string; url?: string }]>(),
  onRemoved: new Ev<[number]>(),
  onReplaced: new Ev<[number, number]>(),
  onActivated: new Ev<[{ tabId: number }]>(),
};
const open = new Map<number, chrome.tabs.Tab>();
let active = 1;

const tab = (id: number, title = `Tab ${id}`) => ({ id, title, url: `https://t${id}.test/`, windowId: 1 }) as chrome.tabs.Tab;
vi.stubGlobal('chrome', {
  runtime: { id: 'ext' },
  windows: { getCurrent: async () => ({ id: 1 }) },
  tabs: {
    get: async (id: number) => {
      const t = open.get(id);
      if (!t) throw new Error('No tab');
      return t;
    },
    query: async () => [open.get(active)].filter(Boolean),
    ...events,
  },
});

const { useTargetTab } = await import('../../src/sidepanel/hooks');
const { usePanelLanes } = await import('../../src/sidepanel/lanes');
const { useLaneTarget } = await import('../../src/sidepanel/lane-target');
const { pinnedTabFromSearch } = await import('../../src/sidepanel/lane-scope');

interface Rig {
  target: () => TargetTab;
  /** Only the lane-backed rig: the store and the lane the target is. */
  store?: LaneStore;
  lane?: string;
  /** A lane of someone else (an MCP session), to own tabs. */
  other?: () => string;
}

let host: HTMLDivElement;
let root: Root;
let latest: TargetTab | undefined;
let rigStore: LaneStore | undefined;
let rigLane: string | undefined;

function PlainProbe() {
  latest = useTargetTab();
  return null;
}

function LaneProbe() {
  const lanes = usePanelLanes();
  const [lane] = useState(() => lanes.store.ensureChat('conv', 'v1', 'Model').id);
  rigStore = lanes.store;
  rigLane = lane;
  latest = useLaneTarget(lanes, lane, { pinned: pinnedTabFromSearch(location.search) });
  return null;
}
const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};
/** Runs the change inside act and lets the async lookups settle. */
const run = async (f: () => void = () => {}) => {
  await act(async () => {
    f();
    await flush();
  });
};

async function mount(kind: 'plain' | 'lane', search = ''): Promise<Rig> {
  history.replaceState({}, '', `/${search}`);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await run(() => root.render(kind === 'plain' ? <PlainProbe /> : <LaneProbe />));
  return {
    target: () => latest!,
    ...(kind === 'lane' ? { store: rigStore, lane: rigLane } : {}),
  };
}

const close = (id: number) => {
  open.delete(id);
  events.onRemoved.fire(id);
};
const replace = (oldId: number, newId: number) => {
  const t = open.get(oldId);
  open.delete(oldId);
  open.set(newId, { ...t!, id: newId });
  events.onReplaced.fire(newId, oldId);
};

beforeEach(() => {
  open.clear();
  for (const id of [1, 2, 3, 5, 6, 7, 9]) open.set(id, tab(id));
  active = 1;
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  latest = undefined;
});

describe.each(['plain', 'lane'] as const)('the scope of %s target', (kind) => {
  it('starts empty, chosen by the user, and follows the viewed tab', async () => {
    const r = await mount(kind);
    expect(r.target().scopeIds).toEqual([]);
    expect(r.target().scopeBy).toBe('user');
    expect(r.target().scope).toEqual([]);
    expect(r.target().viewing?.id).toBe(1);
    expect(r.target().tab?.id).toBe(1);
    expect(r.target().lockLost).toBe(false);
    active = 2;
    await run(() => events.onActivated.fire({ tabId: 2 }));
    expect(r.target().tab?.id).toBe(2);
  });

  it('starts with the tab the panel was opened on (?tabId=)', async () => {
    const r = await mount(kind, '?tabId=7');
    expect(r.target().scopeIds).toEqual([7]);
    expect(r.target().scope.map((t) => t.id)).toEqual([7]);
    expect(r.target().tab?.id).toBe(7);
  });

  it('keeps the chat’s pick of the viewed tab: it follows the view until New chat lets go', async () => {
    const r = await mount(kind);
    await run(() => r.target().setScope([1], 'chat'));
    expect(r.target().scopeIds).toEqual([1]);
    expect(r.target().scopeBy).toBe('chat');
    expect(r.target().tab?.id).toBe(1);
    active = 2;
    await run(() => events.onActivated.fire({ tabId: 2 }));
    expect(r.target().scopeIds).toEqual([1]);
    expect(r.target().tab?.id).toBe(2);
    await run(() => r.target().setScope([], 'chat'));
    expect(r.target().scopeIds).toEqual([]);
    expect(r.target().scopeBy).toBe('chat');
    expect(r.target().lockLost).toBe(false);
  });

  it('a tab the AI opens joins the scope without changing who chose it', async () => {
    const r = await mount(kind);
    await run(() => r.target().setScope([1], 'chat'));
    await run(() => r.target().setScope([1, 5]));
    expect(r.target().scopeIds).toEqual([1, 5]);
    expect(r.target().scopeBy).toBe('chat');
  });

  it('keeps each tab once, and a user choice puts the user’s first tab first', async () => {
    const r = await mount(kind);
    await run(() => r.target().setScope([5, 6, 5], 'user'));
    expect(r.target().scopeIds).toEqual([5, 6]);
    expect(r.target().tab?.id).toBe(5);
    await run(() => r.target().setScope([6, 5]));
    expect(r.target().scopeIds).toEqual([6, 5]);
    expect(r.target().tab?.id).toBe(6);
  });

  it('shows the tabs’ titles as they change', async () => {
    const r = await mount(kind);
    await run(() => r.target().setScope([5], 'user'));
    expect(r.target().scope[0].title).toBe('Tab 5');
    open.set(5, tab(5, 'Renamed'));
    await run(() => events.onUpdated.fire(5, { title: 'Renamed' }));
    expect(r.target().scope[0].title).toBe('Renamed');
    expect(r.target().tab?.title).toBe('Renamed');
  });

  it('reads the scope as it is now, right after a change and before any render', async () => {
    const r = await mount(kind);
    let seen: number[] = [];
    let after: number[] = [];
    await run(() => {
      const t = r.target();
      t.setScope([5, 6], 'user');
      seen = t.currentIds();
      t.dropFromScope([5]);
      after = t.currentIds();
    });
    expect(seen).toEqual([5, 6]);
    expect(after).toEqual([6]);
  });

  describe('a tab closes', () => {
    it('leaves the scope; the others stay and nothing is lost', async () => {
      const r = await mount(kind);
      await run(() => r.target().setScope([5, 6], 'user'));
      await run(() => close(5));
      expect(r.target().scopeIds).toEqual([6]);
      expect(r.target().scope.map((t) => t.id)).toEqual([6]);
      expect(r.target().lockLost).toBe(false);
    });

    it('the last one closing is reported as lost, and a new scope clears it', async () => {
      const r = await mount(kind);
      await run(() => r.target().setScope([5], 'chat'));
      await run(() => close(5));
      expect(r.target().scopeIds).toEqual([]);
      expect(r.target().lockLost).toBe(true);
      expect(r.target().scopeBy).toBe('chat');
      await run(() => r.target().setScope([6], 'chat'));
      expect(r.target().lockLost).toBe(false);
    });

    it('a tab outside the scope changes nothing', async () => {
      const r = await mount(kind);
      await run(() => r.target().setScope([5], 'user'));
      await run(() => close(9));
      expect(r.target().scopeIds).toEqual([5]);
      expect(r.target().lockLost).toBe(false);
    });

    it('letting go of the last tab is not a loss', async () => {
      const r = await mount(kind);
      await run(() => r.target().setScope([5], 'user'));
      await run(() => r.target().dropFromScope([5]));
      expect(r.target().scopeIds).toEqual([]);
      expect(r.target().lockLost).toBe(false);
    });

    it('dropping a tab that is not there keeps the notice', async () => {
      const r = await mount(kind);
      await run(() => r.target().setScope([5, 6], 'user'));
      await run(() => close(5));
      await run(() => close(6));
      expect(r.target().lockLost).toBe(true);
      await run(() => r.target().dropFromScope([99]));
      expect(r.target().lockLost).toBe(true);
    });
  });

  describe('Chrome replaces a tab', () => {
    it('keeps its place under the new id', async () => {
      const r = await mount(kind);
      await run(() => r.target().setScope([5, 6, 7], 'user'));
      await run(() => replace(6, 9));
      expect(r.target().scopeIds).toEqual([5, 9, 7]);
      expect(r.target().scope.map((t) => t.id)).toEqual([5, 9, 7]);
      expect(r.target().lockLost).toBe(false);
    });

    it('the only tab replaced is still the scope, not a loss', async () => {
      const r = await mount(kind);
      await run(() => r.target().setScope([5], 'chat'));
      await run(() => replace(5, 9));
      expect(r.target().scopeIds).toEqual([9]);
      expect(r.target().lockLost).toBe(false);
      expect(r.target().scopeBy).toBe('chat');
    });

    it('a tab outside the scope changes nothing', async () => {
      const r = await mount(kind);
      await run(() => r.target().setScope([5], 'user'));
      await run(() => replace(7, 9));
      expect(r.target().scopeIds).toEqual([5]);
    });
  });

  describe('the user picks a tab', () => {
    it('joins the scope as the user’s and counts once as a pick', async () => {
      const r = await mount(kind);
      await run(() => r.target().setScope([1], 'chat'));
      await run(() => r.target().pickTab(5));
      expect(r.target().scopeIds).toEqual([1, 5]);
      expect(r.target().scopeBy).toBe('user');
      expect(r.target().takePicks()).toEqual([5]);
      expect(r.target().takePicks()).toEqual([]);
    });

    it('the chat’s own tabs and a restored scope are no picks', async () => {
      const r = await mount(kind);
      await run(() => r.target().setScope([1, 2], 'chat'));
      expect(r.target().takePicks()).toEqual([]);
    });

    it('a re-pick is the latest; a pick that left the scope is not offered', async () => {
      const r = await mount(kind);
      await run(() => {
        const t = r.target();
        t.pickTab(5);
        t.pickTab(6);
        t.pickTab(7);
        t.pickTab(5);
        t.dropFromScope([7]);
      });
      expect(r.target().scopeIds).toEqual([5, 6]);
      expect(r.target().takePicks()).toEqual([6, 5]);
    });

    it('picking a tab already in the scope keeps its place and makes it the user’s', async () => {
      const r = await mount(kind);
      await run(() => r.target().setScope([5, 6], 'chat'));
      await run(() => r.target().pickTab(5));
      expect(r.target().scopeIds).toEqual([5, 6]);
      expect(r.target().scopeBy).toBe('user');
    });

    it('a tab dropped and picked again goes last', async () => {
      const r = await mount(kind);
      await run(() => r.target().setScope([5, 6], 'user'));
      await run(() => r.target().dropFromScope([5]));
      await run(() => r.target().pickTab(5));
      expect(r.target().scopeIds).toEqual([6, 5]);
      expect(r.target().tab?.id).toBe(6);
    });

    it('a closed picked tab is not offered', async () => {
      const r = await mount(kind);
      await run(() => r.target().pickTab(5));
      await run(() => close(5));
      expect(r.target().takePicks()).toEqual([]);
    });
  });

  describe('dropFromScope', () => {
    it('takes only the given tabs out and keeps who chose the scope', async () => {
      const r = await mount(kind);
      await run(() => r.target().setScope([1, 5, 6], 'chat'));
      await run(() => r.target().dropFromScope([5, 99]));
      expect(r.target().scopeIds).toEqual([1, 6]);
      expect(r.target().scopeBy).toBe('chat');
    });

    it('changes nothing when none of the tabs is in the scope', async () => {
      const r = await mount(kind);
      await run(() => r.target().setScope([1], 'user'));
      await run(() => r.target().dropFromScope([6]));
      expect(r.target().scopeIds).toEqual([1]);
    });
  });
});

describe('the lane-backed target and the lane store', () => {
  async function withOther() {
    const r = await mount('lane');
    const store = r.store!;
    const other = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' }).id;
    return { r, store, lane: r.lane!, other };
  }

  it('is the lane’s tabs: scope changes show in the store, which gives the lane its tabs in the group', async () => {
    const { r, store, lane } = await withOther();
    await run(() => r.target().setScope([5, 6], 'user'));
    expect(store.tabsOf(lane)).toEqual([5, 6]);
    expect(store.ownerOf(5)).toBe(lane);
    await run(() => r.target().setScope([6]));
    expect(store.ownerOf(5)).toBeUndefined();
    await run(() => r.target().setScope([]));
    // An idle chat that let go of its tabs waits for nothing (no "waiting" dot).
    expect(store.get(lane)?.awaitingTab).toBe(false);
  });

  it('follows the store when a tab is claimed or released from outside', async () => {
    const { r, store, lane } = await withOther();
    await run(() => void store.claim(lane, 5));
    expect(r.target().scopeIds).toEqual([5]);
    await run(() => void store.release(lane, 5));
    expect(r.target().scopeIds).toEqual([]);
    expect(r.target().lockLost).toBe(false);
  });

  it('does not take a tab another lane owns, and says so: setScope returns it, a pick returns false', async () => {
    const { r, store, lane, other } = await withOther();
    store.claim(other, 5);
    let refused: number[] = [];
    await run(() => void (refused = r.target().setScope([5, 6], 'user')));
    expect(refused).toEqual([5]);
    expect(r.target().scopeIds).toEqual([6]);
    expect(store.ownerOf(5)).toBe(other);
    let taken = true;
    await run(() => void (taken = r.target().pickTab(5)));
    expect(taken).toBe(false);
    expect(r.target().scopeIds).toEqual([6]);
    expect(store.tabsOf(other)).toEqual([5]);
    expect(store.tabsOf(lane)).toEqual([6]);
  });

  it('a refused pick of another lane’s tab is no pick; a pick another lane took since still is; one let go of is not', async () => {
    const { r, store, lane, other } = await withOther();
    store.claim(other, 5);
    let taken = true;
    await run(() => void (taken = r.target().pickTab(5)));
    expect(taken).toBe(false);
    expect(r.target().takePicks()).toEqual([]);
    store.release(other, 5);
    await run(() => void r.target().pickTab(5));
    await run(() => void store.move(5, other));
    expect(r.target().takePicks()).toEqual([5]);
    await run(() => void r.target().pickTab(6));
    store.release(lane, 6);
    expect(r.target().takePicks()).toEqual([]);
  });

  it('a tab another lane takes leaves the scope at once, without the lost-lock notice', async () => {
    const { r, store, other } = await withOther();
    await run(() => r.target().setScope([5], 'user'));
    await run(() => void store.move(5, other));
    expect(r.target().scopeIds).toEqual([]);
    expect(r.target().lockLost).toBe(false);
    expect(r.target().currentIds()).toEqual([]);
  });

  it('when the lane ends the scope is empty', async () => {
    const { r, store, lane } = await withOther();
    await run(() => r.target().setScope([5, 6], 'user'));
    await run(() => void store.end(lane));
    expect(r.target().scopeIds).toEqual([]);
    expect(r.target().lockLost).toBe(false);
  });

  it('a replaced tab keeps its owner and alias in the store', async () => {
    const { r, store, lane } = await withOther();
    await run(() => r.target().setScope([5, 6], 'user'));
    await run(() => replace(5, 9));
    expect(store.aliasOf(lane, 9)).toBe('T1');
    expect(store.ownerOf(5)).toBeUndefined();
    expect(r.target().scopeIds).toEqual([9, 6]);
  });
});

describe('pinnedTabFromSearch', () => {
  it('accepts a positive whole number only', () => {
    expect(pinnedTabFromSearch('?tabId=12')).toBe(12);
    for (const bad of ['', '?tabId=', '?tabId=abc', '?tabId=-3', '?tabId=0', '?tabId=1.5', '?tabId=99999999999999999999', '?other=4']) {
      expect(pinnedTabFromSearch(bad)).toBeUndefined();
    }
  });
});
