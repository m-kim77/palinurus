// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import type { SessionFacts } from '../../src/sidepanel/sessions/model';
import type { StripSource } from '../../src/sidepanel/sessions/screen-model';
import { useWaitNotes } from '../../src/sidepanel/sessions/useWaitNotes';

// The session screen's notifier: a badge count and a notification per wait, a click that goes to the
// session and brings its tab to the front, and everything gone when the wait ends.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sent: Record<string, unknown>[] = [];
const created: { id: string; message: string }[] = [];
const cleared: string[] = [];
let clicked: ((id: string) => void) | undefined;
const tabUpdates: number[] = [];

beforeEach(() => {
  setLang('ko');
  sent.length = created.length = cleared.length = tabUpdates.length = 0;
  clicked = undefined;
  vi.stubGlobal('chrome', {
    runtime: { sendMessage: async (m: Record<string, unknown>) => void sent.push(m), getURL: (p: string) => p },
    notifications: {
      create: async (id: string, o: { message: string }) => void created.push({ id, message: o.message }),
      clear: async (id: string) => void cleared.push(id),
      onClicked: { addListener: (f: typeof clicked) => void (clicked = f), removeListener: () => void (clicked = undefined) },
    },
    tabs: { update: async (id: number) => (tabUpdates.push(id), { windowId: 7 }) },
    windows: { update: async () => ({}) },
  });
  vi.spyOn(document, 'hasFocus').mockReturnValue(false);
});
afterEach(() => vi.unstubAllGlobals());

const facts = (over: Partial<SessionFacts> = {}): SessionFacts => ({ activity: 'idle', pending: [], done: false, ...over });
const source = (lane: string, over: Partial<SessionFacts> = {}): StripSource => ({ lane, name: `S ${lane}`, color: 'blue', facts: facts(over) });
const approval = (id: string) => ({ id, kind: 'approval' as const });
const counted = (active: boolean) => sent.filter((m) => m.active === active && m.counted === true).map((m) => m.id);

interface Props {
  sources: StripSource[];
  notify?: boolean;
  enabled?: boolean;
  current?: string;
  runs?: { run: string; state: string }[];
}

function mount() {
  const goTo = vi.fn();
  const store = { list: () => [], tabsOf: (lane: string) => (lane === 'a' ? [41, 42] : []) };
  const Probe = (p: Props) => {
    useWaitNotes({ enabled: p.enabled ?? true, notify: p.notify ?? true, store: store as never, sources: p.sources, current: p.current, runs: p.runs ?? [], goTo });
    return null;
  };
  const root: Root = createRoot(document.createElement('div'));
  const render = (p: Props) => act(async () => root.render(<Probe {...p} />));
  return { render, goTo, unmount: () => act(async () => root.unmount()) };
}

describe('wait notes', () => {
  it('counts a wait on the badge and notifies by the session’s name while its view is not on screen', async () => {
    const m = mount();
    await m.render({ sources: [source('a', { pending: [approval('p1')] })], current: 'b' });

    expect(counted(true)).toEqual(['wait:a:p1']);
    expect(created).toHaveLength(1);
    expect(created[0].message).toContain('S a(파란 묶음)');
  });

  it('does not notify again for a wait it already told, and tells a second one', async () => {
    const m = mount();
    await m.render({ sources: [source('a', { pending: [approval('p1')] })] });
    await m.render({ sources: [source('a', { pending: [approval('p1')] })], current: 'b' });
    await m.render({ sources: [source('a', { pending: [approval('p1'), approval('p2')] })] });

    expect(created).toHaveLength(2);
    expect(counted(true)).toEqual(['wait:a:p1', 'wait:a:p2']);
  });

  it('with the notification setting off still counts the badge', async () => {
    const m = mount();
    await m.render({ sources: [source('a', { pending: [approval('p1')] })], notify: false });

    expect(created).toEqual([]);
    expect(counted(true)).toEqual(['wait:a:p1']);
  });

  it('stays quiet about the session in front while the panel has focus', async () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const m = mount();
    await m.render({ sources: [source('a', { pending: [approval('p1')] })], current: 'a' });

    expect(created).toEqual([]);
    expect(counted(true)).toEqual(['wait:a:p1']);
  });

  it('clears the badge count and the notification when the wait ends', async () => {
    const m = mount();
    await m.render({ sources: [source('a', { pending: [approval('p1')] })] });
    await m.render({ sources: [source('a')] });

    expect(counted(false)).toEqual(['wait:a:p1']);
    expect(cleared).toEqual([created[0].id]);
  });

  it('clears everything when the screen goes away', async () => {
    const m = mount();
    await m.render({ sources: [source('a', { pending: [approval('p1')] }), source('b', { blocked: true })] });
    await m.unmount();

    expect(counted(false).sort()).toEqual(['wait:a:p1', 'wait:b:blocked']);
    expect(cleared).toHaveLength(2);
  });

  it('does nothing while the session screen is off', async () => {
    const m = mount();
    await m.render({ sources: [source('a', { pending: [approval('p1')] })], enabled: false });

    expect(sent).toEqual([]);
    expect(created).toEqual([]);
  });

  it('clicking a notification goes to its session and brings the session’s tab to the front', async () => {
    const m = mount();
    await m.render({ sources: [source('a', { pending: [approval('p1')] })], current: 'b' });
    await act(async () => clicked?.(created[0].id));

    expect(m.goTo).toHaveBeenCalledWith('a');
    expect(tabUpdates).toEqual([41]);
  });

  it('a click on a notification that is not a wait of the screen does nothing', async () => {
    const m = mount();
    await m.render({ sources: [source('a', { pending: [approval('p1')] })] });
    await act(async () => clicked?.('somebody-else'));

    expect(m.goTo).not.toHaveBeenCalled();
  });

  it('a delegate that ended is held for its session until the user opens it', async () => {
    const asks = { list: () => [{ owner: { kind: 'delegate', run: 'r1', parent: 'a' } }] };
    const a = source('a');
    // The run's lane is seen while it lives, so its end can be tied to the session that asked.
    const store = { ...asks, tabsOf: () => [] };
    const goTo = vi.fn();
    const Probe = (p: Props) => {
      useWaitNotes({ enabled: true, notify: true, store: store as never, sources: p.sources, current: p.current, runs: p.runs ?? [], goTo });
      return null;
    };
    const root = createRoot(document.createElement('div'));
    const render = (p: Props) => act(async () => root.render(<Probe {...p} />));
    await render({ sources: [a], current: 'b', runs: [{ run: 'r1', state: 'running' }] });
    await render({ sources: [a], current: 'b', runs: [{ run: 'r1', state: 'done' }] });

    expect(counted(true)).toEqual(['wait:a:run:r1']);
    expect(created[0].message).toContain('위임한 작업이 끝났습니다');

    await render({ sources: [a], current: 'a', runs: [{ run: 'r1', state: 'done' }] });
    expect(counted(false)).toEqual(['wait:a:run:r1']);
  });
});
