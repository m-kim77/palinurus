import { describe, expect, it, vi } from 'vitest';
import { LaneStore } from '../../src/lib/lane';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
  tabs: { onCreated: { addListener: () => {} }, onUpdated: { addListener: () => {}, removeListener: () => {} }, onRemoved: { addListener: () => {}, removeListener: () => {} }, onReplaced: { addListener: () => {}, removeListener: () => {} } },
});
const { getToolDefs } = await import('../../src/lib/agent/tools');
const { bridgeToolDefs } = await import('../../src/lib/bridge/tools');
const { SAVED_INFO_TOOLS } = await import('../../src/lib/agent/saved-info-lock');

const identity = [{ label: 'me', sites: [] }] as never;
const offer = (extra: Record<string, unknown>) => getToolDefs({ vision: false, ...extra } as never);
const names = (defs: { name: string }[]) => defs.map((d) => d.name);

describe('a locked workspace is not offered the saved-info tools', () => {
  it('offers fill_saved and fill_identity with the vault, and leaves them out when locked', () => {
    const base = { hasVault: true, identity };
    expect(names(offer(base))).toEqual(expect.arrayContaining(['fill_saved', 'fill_identity']));
    const locked = offer({ ...base, savedInfoLocked: () => true });
    for (const tool of SAVED_INFO_TOOLS) expect(names(locked)).not.toContain(tool);
  });

  it('does not document fill_form saved while locked', () => {
    const fields = (defs: ReturnType<typeof offer>) => JSON.stringify(defs.find((d) => d.name === 'fill_form'));
    expect(fields(offer({ hasVault: true }))).toContain('saved');
    expect(fields(offer({ hasVault: true, savedInfoLocked: () => true }))).not.toContain('saved');
  });

  it('keeps run_steps and the other tools', () => {
    const locked = names(offer({ hasVault: true, savedInfoLocked: () => true }));
    expect(locked).toEqual(expect.arrayContaining(['run_steps', 'fill_form', 'click']));
  });

  it('leaves the personal tools out of the MCP list when every session is locked', () => {
    const open = names(bridgeToolDefs({ personal: true, hasVault: true, identity }));
    expect(open).toEqual(expect.arrayContaining(['fill_saved', 'fill_personal', 'list_personal', 'ask_user_info']));
    const hidden = names(bridgeToolDefs({ personal: true, hasVault: true, identity, savedInfoHidden: true }));
    for (const tool of SAVED_INFO_TOOLS) expect(hidden).not.toContain(tool);
  });
});

describe('LaneStore.allMcpLanesLocked and its change notice', () => {
  it('is true only while there is an MCP lane and all are locked', async () => {
    const store = new LaneStore();
    expect(store.allMcpLanesLocked()).toBe(false);
    const a = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' });
    const b = store.open({ kind: 'mcp', session: 's2', client: 'Codex' });
    store.setSavedInfoLocked(a.id, true);
    expect(store.allMcpLanesLocked()).toBe(false);
    store.setSavedInfoLocked(b.id, true);
    expect(store.allMcpLanesLocked()).toBe(true);
    const c = store.open({ kind: 'mcp', session: 's3', client: 'Codex' });
    expect(store.allMcpLanesLocked()).toBe(false);
    store.end(c.id);
    expect(store.allMcpLanesLocked()).toBe(true);
  });

  it('notifies after a lock change, a new lane and an ended lane', async () => {
    const store = new LaneStore();
    const fn = vi.fn();
    store.onSavedInfoChange(fn);
    const lane = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' });
    store.setSavedInfoLocked(lane.id, true);
    store.end(lane.id);
    await Promise.resolve();
    expect(fn).toHaveBeenCalledTimes(3);
  });
});
