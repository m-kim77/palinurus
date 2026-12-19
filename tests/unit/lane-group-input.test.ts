import { beforeEach, describe, expect, it } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { groupLabel, planGroups, CHAT_KEY } from '../../src/lib/browser/lane-group-plan';
import { laneGroupBases, LaneStore, withActivity, withTerminalLabel, withWaits, type LaneGroupInput } from '../../src/lib/lane';

beforeEach(() => setLang('ko'));

const input = (more: Partial<LaneGroupInput> = {}): LaneGroupInput => ({
  id: 'lane-1',
  name: 'Claude Code ①',
  color: 'blue',
  title: 'Claude Code ①',
  tabIds: [],
  waiting: false,
  done: false,
  ...more,
});

describe('laneGroupBases', () => {
  it('lists each lane with its name, colour and tabs, leaving the chat out', () => {
    const store = new LaneStore();
    const chat = store.open({ kind: 'chat', conversation: 'c', view: 'v', client: 'Sonnet' });
    const a = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' });
    const b = store.open({ kind: 'mcp', session: 's2', client: 'Claude Code' });
    store.claim(chat.id, 9);
    store.claim(a.id, 1);
    store.claim(b.id, 2);
    store.claim(b.id, 3);

    const bases = laneGroupBases(store);

    expect(bases.map((l) => [l.name, l.color, l.tabIds])).toEqual([
      ['Claude Code ①', a.color, [1]],
      ['Claude Code ②', b.color, [2, 3]],
    ]);
    expect(a.color).not.toBe(b.color);
    expect(bases.every((l) => !l.waiting && !l.done)).toBe(true);
  });

  it('marks a lane with a pending card as waiting until the card is gone', () => {
    const store = new LaneStore();
    const a = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' });
    store.claim(a.id, 1);
    store.addPending(a.id, { id: 'call-1:ask', kind: 'approval' });
    expect(laneGroupBases(store)[0].waiting).toBe(true);
    store.removePending(a.id, 'call-1:ask');
    expect(laneGroupBases(store)[0].waiting).toBe(false);
  });

  it('keeps an ended lane’s tabs for its ✓ group, and lets them go with the lane', () => {
    const store = new LaneStore();
    const a = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' });
    store.claim(a.id, 1);
    store.claim(a.id, 2);
    store.addPending(a.id, { id: 'p', kind: 'approval' });
    store.end(a.id);

    const [ended] = laneGroupBases(store);
    expect(ended).toMatchObject({ done: true, waiting: false, tabIds: [1, 2] });
    expect(store.tabsOf(a.id)).toEqual([]);

    store.forget(a.id);
    expect(laneGroupBases(store)).toEqual([]);
    expect(store.groupTabs(a.id)).toEqual([]);
  });
});

describe('withActivity', () => {
  it('shows a lane’s latest work after its name, and the name alone when it does nothing', () => {
    const bases = [
      { id: 'lane-1', name: 'Claude Code ①', color: 'blue' as const, tabIds: [1], waiting: false, done: false },
      { id: 'lane-2', name: 'Codex ①', color: 'green' as const, tabIds: [2], waiting: false, done: false },
    ];
    const titles = withActivity(bases, [
      { lane: 'lane-1', verb: '읽는 중' },
      { lane: 'lane-9', verb: '이동 중' },
      { lane: 'lane-1', verb: '클릭 중' },
    ]).map((l) => l.title);
    expect(titles).toEqual(['Claude Code ① · 클릭 중', 'Codex ①']);
  });
});

describe('groupLabel', () => {
  it('is the activity title, red with ⚠ while waiting, and the name with ✓ once done', () => {
    expect(groupLabel(input({ title: 'Claude Code ① · 클릭 중' }))).toEqual({ title: 'Claude Code ① · 클릭 중', color: 'blue' });
    expect(groupLabel(input({ title: 'Claude Code ① · 클릭 중', waiting: true }))).toEqual({ title: '⚠ Claude Code ① · 승인 대기', color: 'red' });
    expect(groupLabel(input({ done: true }))).toEqual({ title: 'Claude Code ① ✓', color: 'blue' });
  });

  it('is in English when the panel is', () => {
    setLang('en');
    expect(groupLabel(input({ waiting: true })).title).toBe('⚠ Claude Code ① · waiting for approval');
  });
});

describe('planGroups', () => {
  const plan = (lanes: LaneGroupInput[], chat: number[], left: Record<string, number[]> = {}, held: Record<string, number[]> = {}) =>
    planGroups({ lanes, chat, held: (k) => held[k], left: (k) => new Set(left[k] ?? []) });

  it('gives a tab to one group: a live lane’s before an ended lane’s before the chat’s', () => {
    const result = plan(
      [input({ id: 'ended', done: true, tabIds: [1, 2] }), input({ id: 'live', tabIds: [2, 3] })],
      [1, 3, 4],
    );
    expect(result.map((t) => [t.key, t.tabs])).toEqual([['live', [2, 3]], ['ended', [1]], [CHAT_KEY, [4]]]);
  });

  it('leaves out the tabs a group’s user took out, and takes an ended lane’s tabs from its group once it has one', () => {
    const result = plan(
      [input({ id: 'a', tabIds: [1, 2] }), input({ id: 'b', done: true, tabIds: [3, 4] })],
      [],
      { a: [1] },
      { b: [4] },
    );
    expect(result.map((t) => [t.key, t.tabs])).toEqual([['a', [2]], ['b', [4]], [CHAT_KEY, []]]);
  });
});

describe('the panel terminal’s CLI lane', () => {
  it('shows the terminal’s background label whatever the lane does, waiting and ended included', () => {
    const label = { title: '🤖 Pilot !', color: 'yellow' as const };
    const lanes = [input({ id: 'lane-1', waiting: true }), input({ id: 'lane-2', done: true }), input({ id: 'lane-3' })];
    const shown = withTerminalLabel(lanes, new Set(['lane-1', 'lane-2']), label).map(groupLabel);
    expect(shown).toEqual([label, label, { title: 'Claude Code ①', color: 'blue' }]);
  });

  it('keeps the lane’s own label outside terminal background mode', () => {
    const lanes = [input({ id: 'lane-1', waiting: true })];
    expect(withTerminalLabel(lanes, new Set(['lane-1']), null).map(groupLabel)).toEqual([{ title: '⚠ Claude Code ① · 승인 대기', color: 'red' }]);
  });
});

describe('the kind of wait in the group title', () => {
  it('names the kind: approval, help, folder, stuck, delegate result', () => {
    const title = (waitKind: LaneGroupInput['waitKind']) => groupLabel(input({ waiting: true, waitKind })).title;

    expect(title(undefined)).toBe('⚠ Claude Code ① · 승인 대기');
    expect(title('approval')).toBe('⚠ Claude Code ① · 승인 대기');
    expect(title('help')).toBe('⚠ Claude Code ① · 도움 필요');
    expect(title('folder')).toBe('⚠ Claude Code ① · 폴더 허용 대기');
    expect(title('blocked')).toBe('⚠ Claude Code ① · 막힘');
    expect(title('delegate-stuck')).toBe('⚠ Claude Code ① · 위임 막힘');
    expect(title('delegate-done')).toBe('⚠ Claude Code ① · 위임 결과');
  });

  it('laneGroupBases takes the kind from the most urgent pending item', () => {
    const store = new LaneStore();
    const a = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' });
    store.addPending(a.id, { id: 'f', kind: 'folder' });
    store.addPending(a.id, { id: 'h', kind: 'help' });

    expect(laneGroupBases(store)[0]).toMatchObject({ waiting: true, waitKind: 'help' });
  });

  it('withWaits marks a stuck or delegate wait red and keeps a more urgent pending kind', () => {
    const bases = [input({ id: 'a' }), input({ id: 'b', waiting: true, waitKind: 'approval' }), input({ id: 'c' }), input({ id: 'd', done: true })];

    const marked = withWaits(bases, [
      { lane: 'a', kind: 'delegate-done' },
      { lane: 'a', kind: 'blocked' },
      { lane: 'b', kind: 'blocked' },
      { lane: 'd', kind: 'blocked' },
    ]);

    expect(marked.map((m) => [m.waiting, m.waitKind])).toEqual([
      [true, 'blocked'],
      [true, 'approval'],
      [false, undefined],
      [false, undefined],
    ]);
    expect(bases[0]!.waiting).toBe(false);
  });
});
