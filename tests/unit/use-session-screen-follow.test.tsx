// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useSessionScreen, type SessionScreen } from '../../src/sidepanel/sessions/useSessionScreen';

// The panel follows a tab the user switches to into any session of the row: a chat view, an external
// session, or a CLI terminal session, and a followed session brings its top tab back with it.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let onActivated: ((i: { tabId: number; windowId: number }) => void) | undefined;
vi.stubGlobal('chrome', {
  windows: { getCurrent: async () => ({ id: 1 }) },
  tabs: {
    onActivated: {
      addListener: (f: typeof onActivated) => void (onActivated = f),
      removeListener: () => void (onActivated = undefined),
    },
  },
});

const lane = (id: string, kind: 'chat' | 'mcp') => ({ id, kind, name: id, color: 'blue', activity: 'idle', pending: [], done: false, owner: { kind: 'user' } });
const LANES = [lane('chat-lane', 'chat'), lane('ext-lane', 'mcp'), lane('term-lane', 'mcp')];
const TAB_OWNER: Record<number, string> = { 10: 'chat-lane', 11: 'ext-lane', 12: 'term-lane' };

function setup(top: 'chat' | 'terminal') {
  const calls = { show: [] as string[], top: [] as string[], select: [] as string[] };
  const store = { list: () => LANES, get: (id: string) => LANES.find((l) => l.id === id), ownerOf: (tab: number) => TAB_OWNER[tab] };
  const views = {
    list: () => ['v1'],
    get: () => ({ lane: { id: 'chat-lane' }, chat: {} }),
    active: () => ({ lane: { id: 'chat-lane' } }),
    show: (v: string) => void calls.show.push(v),
  };
  const lanes = { store, terminal: new Set(['term-lane']) };
  const bridge = { records: [{ lane: 'term-lane', sessionId: 's-1' }], delegates: { runs: [] } };
  const terminal = { selectedSessionId: top === 'terminal' ? 's-1' : null, selectSession: (s: string) => void calls.select.push(s) };
  let screen: SessionScreen | undefined;
  const Probe = () => {
    screen = useSessionScreen({ enabled: true, lanes, views, bridge, terminal, top, showTop: (t: string) => void calls.top.push(t) } as never);
    return null;
  };
  return { calls, Probe, screen: () => screen };
}

async function mount(top: 'chat' | 'terminal') {
  const s = setup(top);
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render(<s.Probe />));
  await act(async () => {});
  return { ...s, root };
}
const switchTo = (tabId: number) => act(async () => onActivated?.({ tabId, windowId: 1 }));

beforeEach(() => {
  onActivated = undefined;
});

describe('following a tab the user switched to', () => {
  it('a CLI terminal session’s tab selects it and shows the Terminal tab', async () => {
    const { calls } = await mount('chat');
    await switchTo(12);
    expect(calls.select).toEqual(['s-1']);
    expect(calls.top).toEqual(['terminal']);
  });

  it('a chat view’s tab brings the panel back to Chat from the Terminal tab', async () => {
    const { calls } = await mount('terminal');
    await switchTo(10);
    expect(calls.show).toEqual(['v1']);
    expect(calls.top).toEqual(['chat']);
  });

  it('an external session’s tab opens it and shows Chat from the Terminal tab', async () => {
    const { calls, screen } = await mount('terminal');
    await switchTo(11);
    expect(calls.top).toEqual(['chat']);
    expect(screen()?.openLane).toBe('ext-lane');
  });

  it('the session already on screen is not followed again', async () => {
    const { calls } = await mount('terminal');
    await switchTo(12);
    expect(calls.top).toEqual([]);
  });
});
