import { describe, expect, it } from 'vitest';
import { LANE_COLORS, LaneStore, laneTitle, numberMark, pickColor, smallestFree } from '../../src/lib/lane';
import type { LaneColor } from '../../src/lib/lane';

const mcp = (store: LaneStore, session: string, client = 'Claude Code') => store.open({ kind: 'mcp', session, client });

describe('lane names', () => {
  it('numbers the first lane of a client ① and the next ②', () => {
    const store = new LaneStore();

    const names = [mcp(store, 's1'), mcp(store, 's2')].map((l) => l.name);

    expect(names).toEqual(['Claude Code ①', 'Claude Code ②']);
  });

  it('counts each client name on its own', () => {
    const store = new LaneStore();

    const names = [mcp(store, 's1', 'Claude Code'), mcp(store, 's2', 'Codex'), mcp(store, 's3', 'Claude Code')].map((l) => l.name);

    expect(names).toEqual(['Claude Code ①', 'Codex ①', 'Claude Code ②']);
  });

  it('gives a freed number to the next new lane and leaves the live lane alone', () => {
    const store = new LaneStore();
    const first = mcp(store, 's1');
    const second = mcp(store, 's2');
    store.end(first.id);

    const third = mcp(store, 's3');

    expect(third.name).toBe('Claude Code ①');
    expect(store.get(second.id)?.name).toBe('Claude Code ②');
  });

  it('never renames a live lane when others come and go', () => {
    const store = new LaneStore();
    const a = mcp(store, 's1');
    const b = mcp(store, 's2');
    const c = mcp(store, 's3');
    store.end(a.id);
    mcp(store, 's4');
    store.end(c.id);
    mcp(store, 's5');

    expect(store.get(b.id)?.name).toBe('Claude Code ②');
    expect(store.list({ live: true }).map((l) => l.name).sort()).toEqual(['Claude Code ①', 'Claude Code ②', 'Claude Code ③']);
  });

  it('keeps the user-chosen run name as the client, so agy2 is numbered apart from agy', () => {
    const store = new LaneStore();

    const names = [mcp(store, 's1', 'agy'), mcp(store, 's2', 'agy2'), mcp(store, 's3', 'agy2')].map((l) => l.name);

    expect(names).toEqual(['agy ①', 'agy2 ①', 'agy2 ②']);
  });

  it('shows a ✓ in the title of an ended lane only', () => {
    const store = new LaneStore();
    const lane = mcp(store, 's1');

    const live = laneTitle(lane);
    const done = laneTitle(store.end(lane.id)!.lane);

    expect(live).toBe('Claude Code ①');
    expect(done).toBe('Claude Code ① ✓');
  });

  it('writes numbers past 20 with circled marks and then in brackets', () => {
    const marks = [1, 20, 21, 35, 36, 50, 51].map(numberMark);

    expect(marks).toEqual(['①', '⑳', '㉑', '㉟', '㊱', '㊿', '(51)']);
  });

  it('finds the smallest positive number not in use', () => {
    expect(smallestFree([])).toBe(1);
    expect(smallestFree([1, 2, 4])).toBe(3);
    expect(smallestFree([2, 3])).toBe(1);
  });
});

describe('lane colours', () => {
  it('offers eight colours and never red', () => {
    expect(LANE_COLORS).toHaveLength(8);
    expect(new Set(LANE_COLORS).size).toBe(8);
    expect(LANE_COLORS as readonly string[]).not.toContain('red');
  });

  it('gives eight lanes eight different colours, none of them red', () => {
    const store = new LaneStore();

    const colors = Array.from({ length: 8 }, (_, i) => mcp(store, `s${i}`).color);

    expect(new Set(colors).size).toBe(8);
    expect(colors as string[]).not.toContain('red');
  });

  it('reuses colours from the first one after the eighth lane', () => {
    const store = new LaneStore();
    const first = Array.from({ length: 8 }, (_, i) => mcp(store, `s${i}`).color);

    const ninth = mcp(store, 's8');
    const tenth = mcp(store, 's9');

    expect(ninth.color).toBe(first[0]);
    expect(tenth.color).toBe(first[1]);
  });

  it('gives an ended lane’s colour to the next lane', () => {
    const store = new LaneStore();
    const lanes = Array.from({ length: 3 }, (_, i) => mcp(store, `s${i}`));
    store.end(lanes[1]!.id);

    const next = mcp(store, 's3');

    expect(next.color).toBe(lanes[1]!.color);
  });

  it('prefers a colour nobody uses over one in use', () => {
    const inUse: LaneColor[] = ['blue', 'green'];

    expect(pickColor(inUse)).toBe('yellow');
  });
});
