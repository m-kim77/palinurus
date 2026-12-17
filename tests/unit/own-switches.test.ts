import { beforeEach, describe, expect, it, vi } from 'vitest';
import { collectOwnSwitches, keepOwnSwitches, noteOwnSwitch, ownSwitches, pruneStoredOwnSwitches } from '../../src/lib/browser/own-switches';

describe('own-switches', () => {
  beforeEach(() => keepOwnSwitches([]));

  it('records the tabs the extension switched to, newest last', () => {
    noteOwnSwitch(1, 100);
    noteOwnSwitch(2, 200);

    expect(ownSwitches()).toEqual([
      { tab: 1, at: 100 },
      { tab: 2, at: 200 },
    ]);
  });

  it('keeps a short record only', () => {
    for (let i = 0; i < 40; i++) noteOwnSwitch(i, i);

    expect(ownSwitches()).toHaveLength(16);
    expect(ownSwitches().at(-1)?.tab).toBe(39);
  });

  it('is replaced by what the follower left of it', () => {
    noteOwnSwitch(1, 100);

    keepOwnSwitches([]);

    expect(ownSwitches()).toEqual([]);
  });
});

describe('own-switches across contexts (service worker and panel)', () => {
  const data: Record<string, unknown> = {};
  beforeEach(() => {
    for (const k of Object.keys(data)) delete data[k];
    keepOwnSwitches([]);
    vi.stubGlobal('chrome', {
      storage: {
        session: {
          get: async () => structuredClone(data),
          set: async (items: Record<string, unknown>) => void Object.assign(data, items),
          remove: async (keys: string[]) => void keys.forEach((k) => delete data[k]),
        },
      },
    });
  });

  it('a switch noted in another context is found by the panel, which never saw it in memory', async () => {
    await noteOwnSwitch(5, 300);
    keepOwnSwitches([]); // the panel's own memory knows nothing of it

    expect(await collectOwnSwitches()).toEqual([{ tab: 5, at: 300 }]);
  });

  it('is stored before noteOwnSwitch resolves, so it exists when the browser reports the activation', async () => {
    await noteOwnSwitch(9, 10);

    expect(data['ownSwitch.9']).toBe(10);
  });

  it('merges memory and storage, newest per tab, oldest first', async () => {
    await noteOwnSwitch(1, 100);
    await noteOwnSwitch(2, 200);
    data['ownSwitch.1'] = 500; // the service worker noted tab 1 again, later

    expect(await collectOwnSwitches()).toEqual([
      { tab: 2, at: 200 },
      { tab: 1, at: 500 },
    ]);
  });

  it('drops stored records the follower consumed', async () => {
    await noteOwnSwitch(1, 100);
    await noteOwnSwitch(2, 200);

    await pruneStoredOwnSwitches([{ tab: 2, at: 200 }]);

    expect(Object.keys(data)).toEqual(['ownSwitch.2']);
  });

  it('still records in memory when storage fails', async () => {
    vi.stubGlobal('chrome', { storage: { session: { set: async () => { throw new Error('quota'); }, get: async () => ({}) } } });

    await noteOwnSwitch(3, 30);

    expect(ownSwitches()).toEqual([{ tab: 3, at: 30 }]);
  });
});
