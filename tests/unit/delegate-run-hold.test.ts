import { afterEach, describe, expect, it, vi } from 'vitest';
import { answer, baseSettings, fakeTabs, scripted } from './delegate-fakes';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, attach: async () => {}, sendCommand: async () => ({}) },
  tabs: { onCreated: { addListener: () => {} } },
});
vi.mock('../../src/lib/autoallow/store', () => ({
  autoAllow: { check: vi.fn(async () => ({ allow: false, reason: 'off' })) },
}));

const { DelegateManager } = await import('../../src/lib/delegate/manager');
const { holdingRunLock } = await import('../../src/lib/delegate/run-hold');
const { runLock } = await import('../../src/lib/agent/runlock');

afterEach(() => runLock.set(false));

function setup(reply: Parameters<typeof scripted>[0], tabs = fakeTabs()) {
  const settings = baseSettings();
  const manager = new DelegateManager({
    settings: async () => settings,
    tabs: holdingRunLock(tabs),
    user: { ask: vi.fn(async () => 'once' as const) },
    client: () => scripted(reply),
    identity: async () => [],
  });
  const start = (connection = 'p1') =>
    manager.start({ requester: { session: 's1', client: 'Claude Code' }, connection, task: 'Find it', vault: async () => ({ vault: undefined, vaultLocked: false }) });
  return { manager, start, tabs };
}

const startedRun = async (start: ReturnType<typeof setup>['start'], connection?: string) => {
  const r = await start(connection);
  if (!r.ok) throw new Error(r.message);
  return r.record.run;
};

describe('a delegated run holds the run lock for its whole life (runlock: no whole-panel job beside a workspace)', () => {
  it('refuses a whole-panel job while the run works, and lets it start once the run is done', async () => {
    const { manager, start } = setup([answer('done')]);
    const run = await startedRun(start);
    await manager.wait('s1', run, { timeoutMs: 300_000 });
    await vi.waitFor(() => expect(runLock.busy).toBe(false));
    expect(runLock.tryTake()).toBeDefined();
  });

  it('holds while the run is working and lets go when the user stops it', async () => {
    const { manager, start } = setup(['hang']);
    const run = await startedRun(start);
    expect(runLock.busy).toBe(true);
    expect(runLock.tryTake()).toBeUndefined();
    manager.stopByUser(run);
    await manager.wait('s1', run, { timeoutMs: 300_000 });
    await vi.waitFor(() => expect(runLock.busy).toBe(false));
  });

  it('lets go when the requesting session ends', async () => {
    const { manager, start } = setup(['hang']);
    const run = await startedRun(start);
    expect(runLock.busy).toBe(true);
    manager.endSession('s1');
    await vi.waitFor(() => expect(runLock.busy).toBe(false));
    expect(manager.get('s1', run)?.state).not.toBe('running');
  });

  it('is refused to start while a whole-panel job holds the lock, and takes nothing', async () => {
    const { start, tabs } = setup([answer('done')]);
    runLock.set(true);
    const r = await start();
    expect(r.ok).toBe(false);
    expect(tabs.lease).not.toHaveBeenCalled();
    runLock.set(false);
    expect(runLock.busy).toBe(false);
  });

  it('lets go when the tabs cannot be leased', async () => {
    const tabs = fakeTabs();
    tabs.lease.mockRejectedValueOnce(new Error('no tab'));
    const { start } = setup([answer('done')], tabs);
    expect((await start()).ok).toBe(false);
    expect(runLock.busy).toBe(false);
  });

  it('does not block the requester workspace lock or other runs', async () => {
    const { manager, start } = setup(['hang']);
    const a = await startedRun(start);
    const own = runLock.tryTake('lane-requester');
    expect(own).toBeDefined();
    own!();
    const b = await startedRun(start, 'p2');
    expect(b).not.toBe(a);
    manager.stopByUser(a);
    manager.stopByUser(b);
    await vi.waitFor(() => expect(runLock.busy).toBe(false));
  });
});
