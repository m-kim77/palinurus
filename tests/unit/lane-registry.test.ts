import { describe, expect, it } from 'vitest';
import { activityOf, LaneStore } from '../../src/lib/lane';

describe('lane registry', () => {
  it('makes a lane of each kind with the owner it was made for', () => {
    const store = new LaneStore();

    const chat = store.open({ kind: 'chat', conversation: 'c1', view: 'v1', client: 'Sonnet' });
    const mcp = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' });
    const delegated = store.open({ kind: 'delegate', run: 'd1', parent: mcp.id, client: 'gemma (위임)' });
    const auto = store.open({ kind: 'automation', run: 'a1', client: 'Site test' });

    expect([chat, mcp, delegated, auto].map((l) => l.kind)).toEqual(['chat', 'mcp', 'delegate', 'automation']);
    expect(delegated.owner).toEqual({ kind: 'delegate', run: 'd1', parent: mcp.id });
    expect(new Set([chat.id, mcp.id, delegated.id, auto.id]).size).toBe(4);
  });

  it('the first view uses up no lane colour: the sessions get the colours they had before the chat was a lane', () => {
    const plain = new LaneStore();
    const before = ['s1', 's2'].map((session) => plain.open({ kind: 'mcp', session, client: 'Claude Code' }).color);
    const store = new LaneStore();
    store.ensureChat('c1', 'v1', 'Sonnet');
    const after = ['s1', 's2'].map((session) => store.open({ kind: 'mcp', session, client: 'Claude Code' }).color);
    expect(after).toEqual(before);
  });

  it('every other view owns a group, so views and sessions never share a colour', () => {
    const store = new LaneStore();
    store.ensureChat('c1', 'v1', 'Sonnet');
    const v2 = store.ensureChat('c1', 'v2', 'Sonnet');
    const v3 = store.ensureChat('c1', 'v3', 'Sonnet');
    const mcp = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' });
    const colors = [v2, v3, mcp].map((l) => l.color);
    expect(new Set(colors).size).toBe(3);
  });

  it('keeps one chat lane per conversation tab, all pointing at the same history key', () => {
    const store = new LaneStore();

    const left = store.open({ kind: 'chat', conversation: 'history', view: 'left', client: 'Sonnet' });
    const right = store.open({ kind: 'chat', conversation: 'history', view: 'right', client: 'Sonnet' });
    const other = store.open({ kind: 'chat', conversation: 'other', view: 'left', client: 'Sonnet' });

    expect(left.id).not.toBe(right.id);
    expect(store.chatLanes('history').map((l) => l.id)).toEqual([left.id, right.id]);
    expect(store.chatLanes('other').map((l) => l.id)).toEqual([other.id]);
  });

  it('returns the existing chat lane of a conversation tab instead of making a second one', () => {
    const store = new LaneStore();
    const first = store.ensureChat('history', 'tab-1', 'Sonnet');

    const again = store.ensureChat('history', 'tab-1', 'Sonnet');

    expect(again.id).toBe(first.id);
    expect(store.list()).toHaveLength(1);
  });

  it('makes two lanes for two conversation tabs on the one shared history', () => {
    const store = new LaneStore();

    const one = store.ensureChat('history', 'tab-1', 'Sonnet');
    const two = store.ensureChat('history', 'tab-2', 'Sonnet');

    expect(two.id).not.toBe(one.id);
    expect(store.chatLanes('history').map((l) => l.id)).toEqual([one.id, two.id]);
    expect(store.ensureChat('history', 'tab-2', 'Sonnet').id).toBe(two.id);
  });

  it('makes a new chat lane for a tab whose earlier lane has ended', () => {
    const store = new LaneStore();
    const old = store.ensureChat('history', 'tab-1', 'Sonnet');
    store.end(old.id);

    const next = store.ensureChat('history', 'tab-1', 'Sonnet');

    expect(next.id).not.toBe(old.id);
  });

  it('looks lanes up by id, session and run', () => {
    const store = new LaneStore();
    const mcp = store.open({ kind: 'mcp', session: 's1', client: 'Codex' });
    const run = store.open({ kind: 'delegate', run: 'd1', parent: mcp.id, client: 'gemma' });

    expect(store.get(mcp.id)).toBe(mcp);
    expect(store.laneOfSession('s1')?.id).toBe(mcp.id);
    expect(store.laneOfRun('d1')?.id).toBe(run.id);
    expect(store.get('nope')).toBeUndefined();
    expect(store.laneOfSession('s2')).toBeUndefined();
  });

  it('starts a lane idle, with nothing pending and no tab', () => {
    const store = new LaneStore();

    const lane = store.open({ kind: 'mcp', session: 's1', client: 'Codex' });

    expect(lane).toMatchObject({ activity: 'idle', pending: [], awaitingTab: false, done: false });
    expect(store.tabsOf(lane.id)).toEqual([]);
  });

  it('never gives a new lane the id of an ended one', () => {
    const store = new LaneStore();
    const old = store.open({ kind: 'mcp', session: 's1', client: 'Codex' });
    store.end(old.id);

    const next = store.open({ kind: 'mcp', session: 's2', client: 'Codex' });

    expect(next.id).not.toBe(old.id);
  });
});

describe('forgetting an ended lane', () => {
  it('removes an ended lane from the list', () => {
    const store = new LaneStore();
    const lane = store.open({ kind: 'mcp', session: 's1', client: 'Codex' });
    store.end(lane.id);

    const forgotten = store.forget(lane.id);

    expect(forgotten).toBe(true);
    expect(store.get(lane.id)).toBeUndefined();
    expect(store.list()).toEqual([]);
  });

  it('refuses a live lane', () => {
    const store = new LaneStore();
    const lane = store.open({ kind: 'mcp', session: 's1', client: 'Codex' });

    const forgotten = store.forget(lane.id);

    expect(forgotten).toBe(false);
    expect(store.get(lane.id)?.done).toBe(false);
  });

  it('does nothing for an unknown lane and does not reuse the forgotten id', () => {
    const store = new LaneStore();
    const lane = store.open({ kind: 'mcp', session: 's1', client: 'Codex' });
    store.end(lane.id);
    store.forget(lane.id);

    const forgottenAgain = store.forget(lane.id);
    const next = store.open({ kind: 'mcp', session: 's2', client: 'Codex' });

    expect(forgottenAgain).toBe(false);
    expect(next.id).not.toBe(lane.id);
  });
});

describe('ending a lane', () => {
  it('releases its tabs, which stay unowned', () => {
    const store = new LaneStore();
    const lane = store.open({ kind: 'mcp', session: 's1', client: 'Codex' });
    store.claim(lane.id, 10);
    store.claim(lane.id, 11);

    const ended = store.end(lane.id);

    expect(ended?.releasedTabs).toEqual([10, 11]);
    expect(store.ownerOf(10)).toBeUndefined();
    expect(store.tabsOf(lane.id)).toEqual([]);
  });

  it('drops its pending items and reports them', () => {
    const store = new LaneStore();
    const lane = store.open({ kind: 'mcp', session: 's1', client: 'Codex' });
    store.addPending(lane.id, { id: 'p1', kind: 'approval' });
    store.addPending(lane.id, { id: 'p2', kind: 'folder' });

    const ended = store.end(lane.id);

    expect(ended?.dropped.map((p) => p.id)).toEqual(['p1', 'p2']);
    expect(ended?.lane.pending).toEqual([]);
  });

  it('keeps the lane listed as done, so its group can show ✓', () => {
    const store = new LaneStore();
    const lane = store.open({ kind: 'mcp', session: 's1', client: 'Codex' });

    store.end(lane.id);

    expect(store.get(lane.id)).toMatchObject({ done: true, name: lane.name });
    expect(store.list({ live: true })).toEqual([]);
    expect(store.list({ live: false })).toHaveLength(1);
  });

  it('ends only once', () => {
    const store = new LaneStore();
    const lane = store.open({ kind: 'mcp', session: 's1', client: 'Codex' });
    store.end(lane.id);

    const again = store.end(lane.id);

    expect(again).toBeUndefined();
  });

  it('leaves an ended lane unable to claim a tab', () => {
    const store = new LaneStore();
    const lane = store.open({ kind: 'mcp', session: 's1', client: 'Codex' });
    store.end(lane.id);

    const claim = store.claim(lane.id, 10);

    expect(claim).toEqual({ ok: false, reason: 'no-lane' });
    expect(store.ownerOf(10)).toBeUndefined();
  });

  it('is not found by session once ended, so a new session gets a new lane', () => {
    const store = new LaneStore();
    const lane = store.open({ kind: 'mcp', session: 's1', client: 'Codex' });
    store.end(lane.id);

    expect(store.laneOfSession('s1')).toBeUndefined();
  });

  it('ignores pending items on a lane that is gone', () => {
    const store = new LaneStore();
    const lane = store.open({ kind: 'mcp', session: 's1', client: 'Codex' });
    store.end(lane.id);

    store.addPending(lane.id, { id: 'late', kind: 'approval' });

    expect(store.get(lane.id)?.pending).toEqual([]);
  });

  it('shows a lane with pending items as waiting even when it is otherwise idle', () => {
    const store = new LaneStore();
    const lane = store.open({ kind: 'mcp', session: 's1', client: 'Codex' });

    store.addPending(lane.id, { id: 'p1', kind: 'approval' });
    const waiting = activityOf(store.get(lane.id)!);
    store.removePending(lane.id, 'p1');
    const after = activityOf(store.get(lane.id)!);

    expect(waiting).toBe('waiting');
    expect(after).toBe('idle');
  });

  it('a chat lane follows its model’s name with the smallest number free for it; other lanes keep theirs', () => {
    const store = new LaneStore();
    const a = store.ensureChat('p', 'v1', 'Chat');
    const b = store.ensureChat('p', 'v2', 'Chat');
    const mcp = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' });
    expect([a.name, b.name]).toEqual(['Chat ①', 'Chat ②']);
    expect(store.renameChat(b.id, 'gemma')).toBe(true);
    expect(store.renameChat(a.id, 'gemma')).toBe(true);
    expect([store.get(a.id)?.name, store.get(b.id)?.name]).toEqual(['gemma ②', 'gemma ①']);
    expect(store.renameChat(a.id, 'gemma')).toBe(false);
    expect(store.renameChat(a.id, '')).toBe(false);
    expect(store.renameChat(mcp.id, 'gemma')).toBe(false);
    expect(store.get(mcp.id)?.name).toBe('Claude Code ①');
    store.end(b.id);
    expect(store.renameChat(b.id, 'qwen')).toBe(false);
    expect(store.get(a.id)?.color).toBe(a.color);
  });
});
