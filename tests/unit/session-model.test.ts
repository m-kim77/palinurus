import { beforeEach, describe, expect, it } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import {
  EXTENSION_SWITCH_WINDOW_MS,
  followedSession,
  isExtensionSwitch,
  needsUser,
  orderSessions,
  sessionDot,
  sessionStatus,
  statusLabel,
  type SessionFacts,
} from '../../src/sidepanel/sessions/model';

const facts = (over: Partial<SessionFacts> = {}): SessionFacts => ({ activity: 'idle', pending: [], done: false, ...over });
const pending = (kind: 'approval' | 'help' | 'folder') => [{ id: `p-${kind}`, kind }];

describe('sessionDot', () => {
  it.each<[string, Partial<SessionFacts>, string]>([
    ['idle', {}, 'green'],
    ['running', { activity: 'running' }, 'orange'],
    ['paused', { activity: 'paused' }, 'orange'],
    ['delegating', { delegating: true }, 'orange'],
    ['approval pending', { pending: pending('approval') }, 'red'],
    ['help pending', { pending: pending('help') }, 'red'],
    ['folder pending', { pending: pending('folder') }, 'red'],
    ['blocked', { blocked: true }, 'red'],
    ['waiting for a response, nothing pending', { activity: 'waiting' }, 'orange'],
    ['ended', { done: true }, 'none'],
  ])('%s is %s', (_name, over, dot) => {
    expect(sessionDot(facts(over))).toBe(dot);
  });

  it('shows red over orange when a running session also waits for an answer', () => {
    expect(sessionDot(facts({ activity: 'running', pending: pending('approval') }))).toBe('red');
  });

  it('keeps an idle chat that awaits its first tab green', () => {
    const lane = { ...facts(), awaitingTab: true };
    expect(sessionDot(lane)).toBe('green');
  });

  it('shows no dot for an ended session even if it still lists items', () => {
    expect(sessionDot(facts({ done: true, pending: pending('help'), activity: 'running' }))).toBe('none');
  });
});

describe('sessionStatus and statusLabel', () => {
  beforeEach(() => setLang('ko'));

  it('puts approval before help before folder', () => {
    expect(sessionStatus(facts({ pending: [...pending('folder'), ...pending('help'), ...pending('approval')] }))).toBe('approval');
    expect(sessionStatus(facts({ pending: [...pending('folder'), ...pending('help')] }))).toBe('help');
  });

  it('names every status in Korean', () => {
    expect(statusLabel('approval')).toBe('승인 대기');
    expect(statusLabel('help')).toBe('도움 필요');
    expect(statusLabel('blocked')).toBe('막힘');
    expect(statusLabel('running')).toBe('작업 중');
    expect(statusLabel('delegating')).toBe('위임 중');
    expect(statusLabel('idle')).toBe('쉬는 중');
    expect(statusLabel('waiting')).toBe('응답 기다리는 중');
  });

  it('gives every status its own label', () => {
    const all = ['approval', 'help', 'folder', 'blocked', 'waiting', 'running', 'delegating', 'paused', 'idle', 'ended'] as const;

    expect(new Set(all.map(statusLabel)).size).toBe(all.length);
  });

  it('gives a plain wait the waiting status, and a wait with an item the item’s status', () => {
    expect(sessionStatus(facts({ activity: 'waiting' }))).toBe('waiting');
    expect(sessionStatus(facts({ activity: 'waiting', pending: pending('help') }))).toBe('help');
  });
});

describe('orderSessions', () => {
  const s = (id: string, over: Partial<SessionFacts> = {}) => ({ id, ...facts(over) });

  it('puts approval and help waits first and keeps the order inside each group', () => {
    const list = [
      s('a'),
      s('b', { pending: pending('help') }),
      s('c', { activity: 'running' }),
      s('d', { pending: pending('approval') }),
      s('e', { blocked: true }),
    ];

    expect(orderSessions(list).map((x) => x.id)).toEqual(['b', 'd', 'a', 'c', 'e']);
  });

  it('does not change its input', () => {
    const list = [s('a'), s('b', { pending: pending('help') })];
    orderSessions(list);
    expect(list.map((x) => x.id)).toEqual(['a', 'b']);
  });

  it('counts only waits for the user as needing the user', () => {
    expect(needsUser(facts({ pending: pending('approval') }))).toBe(true);
    expect(needsUser(facts({ blocked: true }))).toBe(false);
    expect(needsUser(facts({ activity: 'running' }))).toBe(false);
  });
});

describe('followedSession', () => {
  const base = {
    activated: 7,
    windowId: 1,
    panelWindowId: 1,
    laneOf: (tab: number) => ({ 7: 'lane-2', 8: 'lane-9' })[tab as 7 | 8],
    current: 'lane-1' as string | undefined,
    sessions: ['lane-1', 'lane-2'],
    own: [] as { tab: number; at: number }[],
    now: 10_000,
  };

  it('follows the owner of a tab the user switched to', () => {
    expect(followedSession(base).lane).toBe('lane-2');
  });

  it('ignores a switch the extension made a moment ago', () => {
    expect(followedSession({ ...base, own: [{ tab: 7, at: 9_500 }] }).lane).toBeUndefined();
  });

  it('uses a recorded extension switch up once, so a later user switch to the same tab is followed', () => {
    const own = [{ tab: 7, at: 9_500 }];

    const first = followedSession({ ...base, own });
    const second = followedSession({ ...base, own: first.own, now: 10_100 });

    expect(first.lane).toBeUndefined();
    expect(first.own).toEqual([]);
    expect(second.lane).toBe('lane-2');
  });

  it('uses up only one of two records for the same tab', () => {
    const own = [{ tab: 7, at: 9_500 }, { tab: 7, at: 9_600 }];

    expect(followedSession({ ...base, own }).own).toEqual([{ tab: 7, at: 9_600 }]);
  });

  it('keeps records for other tabs and drops expired ones', () => {
    const own = [{ tab: 99, at: 9_900 }, { tab: 50, at: 1_000 }];

    const r = followedSession({ ...base, own });

    expect(r.lane).toBe('lane-2');
    expect(r.own).toEqual([{ tab: 99, at: 9_900 }]);
  });

  it('follows again once the extension switch is older than the window', () => {
    const at = base.now - EXTENSION_SWITCH_WINDOW_MS - 1;

    const r = followedSession({ ...base, own: [{ tab: 7, at }] });

    expect(r.lane).toBe('lane-2');
    expect(r.own).toEqual([]);
  });

  it('ignores a switch in another window and does not use up the record', () => {
    const own = [{ tab: 7, at: 9_500 }];

    const r = followedSession({ ...base, windowId: 2, own });

    expect(r.lane).toBeUndefined();
    expect(r.own).toEqual(own);
  });

  it('stays when the panel already shows the owner', () => {
    expect(followedSession({ ...base, current: 'lane-2' }).lane).toBeUndefined();
  });

  it('stays on a tab nobody owns', () => {
    expect(followedSession({ ...base, activated: 50 }).lane).toBeUndefined();
  });

  it('stays when the owner has no tab in the row', () => {
    expect(followedSession({ ...base, activated: 8 }).lane).toBeUndefined();
  });

  it('follows when the panel shows nothing yet', () => {
    expect(followedSession({ ...base, current: undefined }).lane).toBe('lane-2');
  });

  it('does not treat a switch time in the future as the extension’s', () => {
    expect(isExtensionSwitch(7, [{ tab: 7, at: 20_000 }], 10_000)).toBe(false);
    expect(followedSession({ ...base, own: [{ tab: 7, at: 20_000 }] }).lane).toBe('lane-2');
  });
});
