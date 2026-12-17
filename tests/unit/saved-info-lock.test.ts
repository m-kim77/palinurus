import { describe, expect, it, vi } from 'vitest';
import { LaneStore } from '../../src/lib/lane';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
  tabs: { onCreated: { addListener: () => {} }, onUpdated: { addListener: () => {}, removeListener: () => {} }, onRemoved: { addListener: () => {}, removeListener: () => {} }, onReplaced: { addListener: () => {}, removeListener: () => {} } },
});
const { executeTool, getToolDefs } = await import('../../src/lib/agent/tools');
const { bridgeToolDefs } = await import('../../src/lib/bridge/tools');
const { SAVED_INFO_LOCKED_TEXT, savedInfoLocked, withoutSavedInfo } = await import('../../src/lib/agent/saved-info-lock');
const { underLivePolicy } = await import('../../src/lib/agent/live-policy');

describe('the saved-info lock of a lane', () => {
  it('starts allowed and is toggled only through the store', () => {
    const store = new LaneStore();
    const lane = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' });

    expect(store.savedInfoLocked(lane.id)).toBe(false);
    expect(store.setSavedInfoLocked(lane.id, true)).toBe(true);
    expect(store.savedInfoLocked(lane.id)).toBe(true);
    expect(store.setSavedInfoLocked(lane.id, true)).toBe(false);
    expect(store.setSavedInfoLocked(lane.id, false)).toBe(true);
    expect(store.savedInfoLocked(lane.id)).toBe(false);
  });

  it('is inherited by a delegate lane and not by a sibling', () => {
    const store = new LaneStore();
    const parent = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' });
    const other = store.open({ kind: 'mcp', session: 's2', client: 'Codex' });
    const child = store.open({ kind: 'delegate', run: 'r1', parent: parent.id, client: 'gemma' });
    store.setSavedInfoLocked(parent.id, true);

    expect(store.savedInfoLocked(child.id)).toBe(true);
    expect(store.savedInfoLocked(other.id)).toBe(false);
  });

  it('is forgotten when the lane ends, and cannot be set on an ended lane', () => {
    const store = new LaneStore();
    const lane = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' });
    store.setSavedInfoLocked(lane.id, true);

    store.end(lane.id);

    expect(store.savedInfoLocked(lane.id)).toBe(false);
    expect(store.setSavedInfoLocked(lane.id, true)).toBe(false);
  });
});

describe('a locked workspace', () => {
  const locked = { browser: {} as never, vision: false, savedInfoLocked: () => true };

  it.each(['fill_saved', 'fill_identity', 'fill_personal', 'list_personal', 'ask_user_info'])('refuses %s with the Korean note saying where to allow it', async (name) => {
    const r = await executeTool(name, {}, locked);

    expect(r.error).toBe(true);
    expect(r.text).toBe(SAVED_INFO_LOCKED_TEXT);
    expect(r.text).toContain('저장 정보');
    expect(r.text).toContain('작업 대상 줄');
  });

  it('does not refuse for a workspace that is not locked (the vault rules decide there)', async () => {
    const r = await executeTool('list_personal', {}, { browser: {} as never, vision: false, savedInfoLocked: () => false });

    expect(r.text).not.toBe(SAVED_INFO_LOCKED_TEXT);
  });

  it('counts a lock that cannot be read as locked', () => {
    expect(savedInfoLocked({ savedInfoLocked: () => { throw new Error('gone'); } })).toBe(true);
    expect(savedInfoLocked({})).toBe(false);
  });

  it('takes the vault, identity profiles and personal access out of the context, also under a live vault', () => {
    const entry = { key: 'pw', label: 'Password', value: 'secret-value', kind: 'secret' as const, origins: ['https://example.com'] };
    const ctx = { ...locked, vault: [entry], identity: [{ label: 'Me', sites: [] }], vaultLocked: false } as never;

    const stripped = withoutSavedInfo(ctx);
    const live = underLivePolicy(ctx, { vault: [entry], vaultLocked: false } as never);

    for (const c of [stripped, live]) {
      expect(c.vault).toBeUndefined();
      expect(c.identity).toBeUndefined();
      expect(c.personal).toBeUndefined();
      expect(c.unlockVault).toBeUndefined();
    }
  });
});

describe('no tool changes the lock', () => {
  it('none offered to the model or over MCP names or takes it', () => {
    const everything = { folders: [{ id: 'f', name: 'f' }] as never, vision: true, web: {} as never, tabs: {} as never, toolGroups: { qa: true, dev: true }, linkCheck: true, hasVault: true };
    const defs = [...getToolDefs(everything as never), ...bridgeToolDefs(everything as never)];
    const LOCK = /saved.?info|vault.?(lock|allow)|(lock|unlock|allow).?(vault|saved|lane|workspace)/i;

    expect(defs.filter((d) => LOCK.test(d.name) || LOCK.test(JSON.stringify(d.parameters))).map((d) => d.name)).toEqual([]);
  });
});
