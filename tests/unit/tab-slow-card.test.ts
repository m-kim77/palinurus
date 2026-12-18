import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';

vi.stubGlobal('chrome', { tabs: { get: async () => ({ id: 9, status: 'complete', frozen: false }) } });
const { tabHealth } = await import('../../src/lib/browser/tab-health');
const { CardQueue } = await import('../../src/sidepanel/card-queue');
const { followTabHealth, slowLine } = await import('../../src/sidepanel/tab-slow-ask');
const { issueMessage } = await import('../../src/lib/browser/tab-state');
const { runLock } = await import('../../src/lib/agent/runlock');

setLang('ko');
const issue = (over: object = {}) => ({ tabId: 9, alias: 'T2', kind: 'slow' as const, step: '화면 읽는 중', since: 1_000, blocking: false, token: 1, lane: 'lane-a', owner: 'Claude Code ①', ...over });

describe('slow tab cards', () => {
  beforeEach(() => tabHealth.reset());

  it('shows the target tab, step and elapsed time while a tab is slow', () => {
    expect(slowLine(issue(), 13_000)).toBe('T2 · 화면 읽는 중 · 12초');
  });

  it('uses the fixed messages for frozen, discarded, unknown and timed out tabs', () => {
    expect(issueMessage('frozen', 'T2')).toBe('T2가 일시정지됐습니다');
    expect(issueMessage('discarded', 'T2')).toBe('T2를 열면 페이지가 다시 로드될 수 있습니다');
    expect(issueMessage('unconfirmed', 'T2')).toBe('T2 응답 대기 중');
    expect(issueMessage('timeout', 'T2')).toBe('T2에서 30초 동안 응답이 없습니다. 제출 여부를 확인해 주세요.');
    expect(slowLine(issue({ kind: 'timeout' }), 99_000)).toBe('T2에서 30초 동안 응답이 없습니다. 제출 여부를 확인해 주세요.');
  });

  it('keeps a card in step with the tab health list; 탭 보기 moves only when pressed, 상태 다시 확인 only rechecks', async () => {
    const cards = new CardQueue();
    const goTo = vi.fn();
    const stop = vi.fn();
    const off = followTabHealth({ cards, goTo, stop });
    tabHealth.set(issue({ kind: 'timeout', blocking: true }));
    expect(cards.all()).toHaveLength(1);
    const card = cards.all()[0];
    expect(card.kind).toBe('tabslow');
    expect(card.owner).toEqual({ label: 'Claude Code ①', lane: 'lane-a' });
    expect(goTo).not.toHaveBeenCalled();
    if (card.kind !== 'tabslow') throw new Error('kind');
    card.card.view();
    expect(goTo).toHaveBeenCalledWith(9);
    card.card.stop();
    expect(stop).toHaveBeenCalledWith('lane-a');
    card.card.recheck();
    await vi.waitFor(() => expect(cards.all()).toHaveLength(0));
    off();
  });

  it('a slow-tab notice never hides a question that waits for the user', () => {
    const cards = new CardQueue();
    cards.slot('t', 'tabslow', { label: 'x' })({ issue: issue(), view: () => {}, recheck: () => {}, stop: () => {} });
    cards.slot('q', 'confirm', { label: 'x' })({ what: 'Pay', kind: 'click' } as never);
    expect(cards.all().map((c) => c.kind)).toEqual(['confirm', 'tabslow']);
  });
});

describe('workspaces running at once', () => {
  it('counts the held workspaces so a tab is not brought to the front while another one runs', async () => {
    expect(runLock.activeCount).toBe(0);
    const a = runLock.tryTake('a');
    expect(runLock.activeCount).toBe(1);
    const b = runLock.tryTake('b');
    expect(runLock.activeCount).toBe(2);
    a?.();
    b?.();
    expect(runLock.activeCount).toBe(0);
  });
});

describe('slow tab cards and the lane', () => {
  beforeEach(() => tabHealth.reset());
  const fakeLanes = () => {
    const pending = new Set<string>();
    const lanes = {
      store: { addPending: (_l: string, p: { id: string }) => pending.add(p.id), removePending: (_l: string, id: string) => pending.delete(id) },
      changed: vi.fn(),
    };
    return { lanes: lanes as never, pending };
  };

  it('raises the lane waiting state for a tab that needs the user, not for a plain slow one', () => {
    const cards = new CardQueue();
    const { lanes, pending } = fakeLanes();
    const off = followTabHealth({ cards, goTo: vi.fn(), stop: vi.fn(), lanes: () => lanes });
    tabHealth.set(issue());
    expect(pending.size).toBe(0);
    tabHealth.set(issue({ kind: 'frozen', blocking: true, token: 2 }));
    expect(pending.size).toBe(1);
    expect(cards.all()).toHaveLength(1);
    tabHealth.clear(9);
    expect(pending.size).toBe(0);
    expect(cards.all()).toHaveLength(0);
    off();
  });

  it('lets go of the lane waiting state when the follower stops', () => {
    const cards = new CardQueue();
    const { lanes, pending } = fakeLanes();
    const off = followTabHealth({ cards, goTo: vi.fn(), stop: vi.fn(), lanes: () => lanes });
    tabHealth.set(issue({ kind: 'timeout', blocking: true }));
    expect(pending.size).toBe(1);
    off();
    expect(pending.size).toBe(0);
  });

  it('opens a new card when a later issue of the tab belongs to another lane', () => {
    const cards = new CardQueue();
    const off = followTabHealth({ cards, goTo: vi.fn(), stop: vi.fn() });
    tabHealth.set(issue());
    expect(cards.all()[0].owner).toEqual({ label: 'Claude Code ①', lane: 'lane-a' });
    tabHealth.set(issue({ lane: 'lane-b', owner: 'Other', token: 2 }));
    expect(cards.all()).toHaveLength(1);
    expect(cards.all()[0].owner).toEqual({ label: 'Other', lane: 'lane-b' });
    off();
  });
});
