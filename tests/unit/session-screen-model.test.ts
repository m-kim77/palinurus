import { beforeEach, describe, expect, it } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { LaneStore } from '../../src/lib/lane';
import type { SessionFacts } from '../../src/sidepanel/sessions/model';
import {
  addTabPlan,
  addTabSheetText,
  cardBelongsTo,
  chatPending,
  externalRunInProgress,
  isPuttableUrl,
  laneOfTerminalSession,
  screenLaneId,
  sessionFacts,
  stripSummary,
  terminalSessionOfLane,
  waitingStrip,
  workTargetItems,
  workTargetSummary,
  type StripSource,
} from '../../src/sidepanel/sessions/screen-model';

const facts = (over: Partial<SessionFacts> = {}): SessionFacts => ({ activity: 'idle', pending: [], done: false, ...over });
const wait = (kind: 'approval' | 'help' | 'folder', n = 1) => Array.from({ length: n }, (_, i) => ({ id: `${kind}-${i}`, kind }));
const source = (lane: string, over: Partial<SessionFacts> = {}): StripSource => ({ lane, name: `S ${lane}`, color: 'blue', facts: facts(over) });

beforeEach(() => setLang('ko'));

describe('work-target row', () => {
  const info = new Map([
    [1, { title: 'Shop', url: 'http://localhost:5173/cart' }],
    [3, { title: 'Docs', url: 'https://example.com/a' }],
  ]);

  it('lists the given tabs only, with the session’s alias, title and host', () => {
    const items = workTargetItems([1, 2, 3], (t) => `T${t}`, info);

    expect(items.map((i) => [i.id, i.alias, i.host])).toEqual([
      [1, 'T1', 'localhost:5173'],
      [3, 'T3', 'example.com'],
    ]);
  });

  it('names the tab in front when it is the session’s, else the first', () => {
    const items = workTargetItems([1, 3], (t) => `T${t}`, info);

    expect(workTargetSummary(items, 3).current?.id).toBe(3);
    expect(workTargetSummary(items, 99).current?.id).toBe(1);
    expect(workTargetSummary([], undefined)).toEqual({ current: undefined, count: 0 });
  });

  it('only web pages can be put in a session', () => {
    expect(isPuttableUrl('https://a.test/')).toBe(true);
    expect(isPuttableUrl('chrome-extension://x/sidepanel.html')).toBe(false);
    expect(isPuttableUrl('chrome://settings')).toBe(false);
    expect(isPuttableUrl(undefined)).toBe(false);
  });
});

describe('addTabPlan', () => {
  const store = new LaneStore();
  const a = store.open({ kind: 'mcp', session: 's-a', client: 'Claude Code' });
  const b = store.open({ kind: 'mcp', session: 's-b', client: 'Codex' });
  store.claim(a.id, 10);
  store.claim(b.id, 20);
  const plan = (lane: string, tab: number) => addTabPlan(store.list({ live: true }), (t) => store.ownerOf(t), lane, tab);

  it('a tab nobody has goes in', () => {
    expect(plan(a.id, 11)).toEqual({ kind: 'free' });
  });

  it('a tab the session has already needs nothing', () => {
    expect(plan(a.id, 10)).toEqual({ kind: 'already' });
  });

  it('a tab another session has names that session; an idle owner is not stopped', () => {
    expect(plan(a.id, 20)).toMatchObject({ kind: 'taken', owner: b.id, ownerName: 'Codex ①', stops: false });
  });

  it('a working owner would stop, and the sheet says so', () => {
    store.setActivity(b.id, 'running');

    const p = plan(a.id, 20);

    expect(p).toMatchObject({ kind: 'taken', stops: true, status: 'running' });
    const text = addTabSheetText(p as never, 'Claude Code ①', 'Shop · localhost');
    expect(text.body).toContain('Codex ①');
    expect(text.body).toContain('중지');
    store.setActivity(b.id, 'idle');
  });

  it('an owner that waits for an approval would stop too', () => {
    store.addPending(b.id, { id: 'c1', kind: 'approval' });

    expect(plan(a.id, 20)).toMatchObject({ kind: 'taken', stops: true, status: 'approval' });
    store.removePending(b.id, 'c1');
  });

  it('a tab lent to a delegated run is not moved', () => {
    const run = store.open({ kind: 'delegate', run: 'r1', parent: b.id, client: 'gemma' });
    store.claim(run.id, 30);

    expect(plan(a.id, 30)).toEqual({ kind: 'refused', reason: 'lent' });
  });

  it('an ended session takes no tab', () => {
    const ended = store.open({ kind: 'mcp', session: 's-c', client: 'agy' });
    store.end(ended.id);

    expect(plan(ended.id, 11)).toEqual({ kind: 'refused', reason: 'no-session' });
  });

  it('the free sheet names the session and the tab', () => {
    const text = addTabSheetText({ kind: 'free' }, 'Codex ①', 'Shop · localhost');

    expect(text.title).toContain('Codex ①');
    expect(text.body).toContain('Shop · localhost');
  });
});

describe('sessionFacts', () => {
  const store = new LaneStore();
  const parent = store.open({ kind: 'mcp', session: 'p', client: 'Claude Code' });
  const run = store.open({ kind: 'delegate', run: 'r', parent: parent.id, client: 'gemma' });
  const lanes = () => store.list({ live: true });

  it('a delegated run’s waits count for the session that asked, and mark it as delegating', () => {
    store.addPending(run.id, { id: 'x', kind: 'approval' });

    const f = sessionFacts(lanes(), parent.id)!;

    expect(f.pending.map((p) => p.kind)).toEqual(['approval']);
    expect(f.delegating).toBe(true);
    expect(screenLaneId((id) => store.get(id), run.id)).toBe(parent.id);
    expect(screenLaneId((id) => store.get(id), parent.id)).toBe(parent.id);
  });

  it('adds a chat view’s own waits and is undefined for an unknown lane', () => {
    const f = sessionFacts(lanes(), parent.id, chatPending({ captchaPending: {}, pending: {} }))!;

    expect(f.pending.map((p) => p.kind).sort()).toEqual(['approval', 'approval', 'help']);
    expect(sessionFacts(lanes(), 'nope')).toBeUndefined();
    expect(chatPending({})).toEqual([]);
  });

  it('an external session that lost its last tab is blocked only while a call of it runs; idle, and an empty chat lane, are not', () => {
    const blockedStore = new LaneStore();
    const ext = blockedStore.open({ kind: 'mcp', session: 'q', client: 'Claude Code' });
    const chat = blockedStore.open({ kind: 'chat', conversation: 'c1', view: 'v1', client: 'Chat' });
    blockedStore.claim(ext.id, 5);
    blockedStore.tabClosed(5);
    const live = blockedStore.list({ live: true });

    expect(sessionFacts(live, ext.id, [], { callRunning: true })?.blocked).toBe(true);
    expect(sessionFacts(live, ext.id)?.blocked).toBeUndefined();
    expect(sessionFacts(live, ext.id, [], { callRunning: false })?.blocked).toBeUndefined();
    expect(sessionFacts(live, chat.id, [], { callRunning: true })?.blocked).toBeUndefined();
  });
});

describe('waitingStrip', () => {
  it('lists other sessions that wait for the user, approvals first, and leaves out the one on screen', () => {
    const items = waitingStrip(
      [source('a', { pending: wait('help') }), source('b', { pending: wait('approval') }), source('c', { activity: 'running' }), source('d', { pending: wait('approval') })],
      'd',
    );

    expect(items.map((i) => [i.lane, i.status])).toEqual([
      ['b', 'approval'],
      ['a', 'help'],
    ]);
  });

  it('with no session on screen (another top tab) every waiting session is listed', () => {
    expect(waitingStrip([source('a', { pending: wait('folder') }), source('b', { pending: wait('approval') })], undefined).map((i) => i.lane)).toEqual(['b', 'a']);
  });

  it('sessions that only work or delegate are not listed', () => {
    expect(waitingStrip([source('a', { activity: 'running' }), source('c', { delegating: true })], undefined)).toEqual([]);
  });

  it('a stuck session is listed after the approvals, help and folders', () => {
    const items = waitingStrip([source('a', { blocked: true }), source('b', { pending: wait('folder') })], undefined);

    expect(items.map((i) => [i.lane, i.status])).toEqual([
      ['b', 'folder'],
      ['a', 'blocked'],
    ]);
    expect(stripSummary(items.slice(1))!.label).toBe('S a · 막힘');
  });

  it('a held delegate end is listed on the session that asked, as stuck or as a result', () => {
    const held = [
      { key: 'a:run:1', lane: 'a', name: 'S a', color: 'blue' as const, kind: 'delegate-done' as const },
      { key: 'b:run:2', lane: 'b', name: 'S b', color: 'blue' as const, kind: 'delegate-stuck' as const },
    ];

    const items = waitingStrip([source('a'), source('b'), source('c')], 'c', held);

    expect(items.map((i) => [i.lane, i.status])).toEqual([
      ['b', 'delegate-stuck'],
      ['a', 'delegate-done'],
    ]);
    expect(stripSummary(items)!.label).toBe('S b · 위임 막힘 외 1건');
    expect(waitingStrip([source('a')], 'a', held).map((i) => i.lane)).toEqual(['b']);
  });

  it('summarises as "name · status 외 N건" and has nothing to say when empty', () => {
    const items = waitingStrip([source('a', { pending: wait('approval', 2) }), source('b', { pending: wait('help') })], undefined);

    const summary = stripSummary(items)!;

    expect(summary.head.lane).toBe('a');
    expect(summary.more).toBe(2);
    expect(summary.label).toBe('S a · 승인 대기 외 2건');
    expect(stripSummary([])).toBeUndefined();
    expect(stripSummary(waitingStrip([source('a', { pending: wait('approval') })], undefined))!.label).toBe('S a · 승인 대기');
  });
});

describe('cards on their own screen', () => {
  const card = (lane?: string) => ({ owner: { label: 'x', ...(lane ? { lane } : {}) } });
  const screenOf = (lane: string) => (lane === 'run-1' ? 'parent' : lane);

  it('shows a card only on the screen of its own session', () => {
    expect(cardBelongsTo(card('a'), 'a', screenOf)).toBe(true);
    expect(cardBelongsTo(card('a'), 'b', screenOf)).toBe(false);
    expect(cardBelongsTo(card('a'), undefined, screenOf)).toBe(false);
  });

  it('a delegated run’s card shows on the session that asked for it', () => {
    expect(cardBelongsTo(card('run-1'), 'parent', screenOf)).toBe(true);
    expect(cardBelongsTo(card('run-1'), 'run-1', screenOf)).toBe(false);
  });

  it('a card with no lane shows wherever cards show', () => {
    expect(cardBelongsTo(card(), 'a', screenOf)).toBe(true);
    expect(cardBelongsTo(card(), undefined, screenOf)).toBe(true);
  });
});

describe('terminal sessions and lanes', () => {
  const records = [{ lane: 'l1' }, { lane: 'l2', sessionId: 'h-2' }, { lane: 'l1', sessionId: 'h-1' }];

  it('maps both ways through the records a call confirmed', () => {
    expect(laneOfTerminalSession(records, 'h-1')).toBe('l1');
    expect(terminalSessionOfLane(records, 'l2')).toBe('h-2');
  });

  it('knows nothing of a session that has made no call', () => {
    expect(laneOfTerminalSession(records, 'h-9')).toBeUndefined();
    expect(laneOfTerminalSession(records, null)).toBeUndefined();
    expect(terminalSessionOfLane(records, 'l9')).toBeUndefined();
  });
});

describe('externalRunInProgress', () => {
  it('is true while a call of the session is in flight, it waits for the user, or its delegated work goes on', () => {
    expect(externalRunInProgress([{ status: 'ok' }], facts())).toBe(false);
    expect(externalRunInProgress([], undefined)).toBe(false);
    expect(externalRunInProgress([{ status: 'ok' }, { status: 'running' }], facts())).toBe(true);
    expect(externalRunInProgress([], facts({ pending: wait('approval') }))).toBe(true);
    expect(externalRunInProgress([], facts({ delegating: true }))).toBe(true);
    expect(externalRunInProgress([{ status: 'running' }], facts({ done: true }))).toBe(true);
  });

  it('is false for a session that ended with no call in flight', () => {
    expect(externalRunInProgress([{ status: 'error' }, { status: 'declined' }], facts({ done: true }))).toBe(false);
  });
});
