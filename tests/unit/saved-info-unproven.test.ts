import { describe, expect, it } from 'vitest';
import { LaneStore } from '../../src/lib/lane';

describe('a lane of unproven calls', () => {
  it('is locked for saved info and the user cannot unlock it', () => {
    const store = new LaneStore();
    const lane = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' });
    store.markUnproven(lane.id);
    expect(store.savedInfoLocked(lane.id)).toBe(true);
    expect(store.setSavedInfoLocked(lane.id, false)).toBe(false);
    expect(store.savedInfoLocked(lane.id)).toBe(true);
  });

  it('counts as locked, so it does not keep the saved-info tools in the shared list', () => {
    const store = new LaneStore();
    const proven = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' });
    const unproven = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' });
    store.markUnproven(unproven.id);
    expect(store.allMcpLanesLocked()).toBe(false);
    store.setSavedInfoLocked(proven.id, true);
    expect(store.allMcpLanesLocked()).toBe(true);
  });

  it('a delegate lane under it is locked too, and it is forgotten when the lane ends', () => {
    const store = new LaneStore();
    const parent = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' });
    store.markUnproven(parent.id);
    const child = store.open({ kind: 'delegate', run: 'r1', parent: parent.id, client: 'gemma' });
    expect(store.savedInfoLocked(child.id)).toBe(true);
    store.end(parent.id);
    expect(store.savedInfoLocked(parent.id)).toBe(false);
  });
});
