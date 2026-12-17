import { describe, expect, it } from 'vitest';
import { LaneStore } from '../../src/lib/lane';
import { cardBelongsTo, laneOfTerminalSession, terminalSessionOfLane } from '../../src/sidepanel/sessions/screen-model';

describe('the terminal session a lane was proven to belong to', () => {
  it('is known from the first proven call, without any call record', () => {
    const store = new LaneStore();
    const lane = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' });

    expect(store.setTerminalSession(lane.id, 'h-1')).toBe(true);

    expect(laneOfTerminalSession([], 'h-1', (s) => store.laneOfTerminalSession(s))).toBe(lane.id);
    expect(terminalSessionOfLane([], lane.id, (l) => store.terminalSessionOf(l))).toBe('h-1');
  });

  it('keeps the first proof: neither the lane nor the session can be relabelled', () => {
    const store = new LaneStore();
    const a = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' });
    const b = store.open({ kind: 'mcp', session: 's2', client: 'Codex' });
    store.setTerminalSession(a.id, 'h-1');

    expect(store.setTerminalSession(a.id, 'h-2')).toBe(false);
    expect(store.setTerminalSession(b.id, 'h-1')).toBe(false);
    expect(store.laneOfTerminalSession('h-1')).toBe(a.id);
    expect(store.terminalSessionOf(b.id)).toBeUndefined();
  });

  it('is forgotten when the lane ends', () => {
    const store = new LaneStore();
    const lane = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' });
    store.setTerminalSession(lane.id, 'h-1');

    store.end(lane.id);

    expect(store.laneOfTerminalSession('h-1')).toBeUndefined();
  });

  it('puts the lane first and the records second, and knows nothing of a session never proven', () => {
    const records = [{ lane: 'l1', sessionId: 'h-1' }];

    expect(laneOfTerminalSession(records, 'h-1', () => 'other')).toBe('l1');
    expect(laneOfTerminalSession([], 'h-9', () => undefined)).toBeUndefined();
    expect(laneOfTerminalSession([], null, () => 'l1')).toBeUndefined();
  });

  it('lets the cards of a proven terminal lane show on its view only, even when the records were cleared', () => {
    const store = new LaneStore();
    const mine = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' });
    const other = store.open({ kind: 'mcp', session: 's2', client: 'Codex' });
    store.setTerminalSession(mine.id, 'h-1');
    const screenOf = (lane: string) => lane;
    const card = (lane: string) => ({ owner: { label: 'x', lane } });
    const shown = laneOfTerminalSession([], 'h-1', (s) => store.laneOfTerminalSession(s));

    expect(cardBelongsTo(card(mine.id), shown, screenOf)).toBe(true);
    expect(cardBelongsTo(card(other.id), shown, screenOf)).toBe(false);
  });
});
