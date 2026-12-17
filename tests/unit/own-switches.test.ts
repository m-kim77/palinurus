import { beforeEach, describe, expect, it } from 'vitest';
import { keepOwnSwitches, noteOwnSwitch, ownSwitches } from '../../src/lib/browser/own-switches';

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
