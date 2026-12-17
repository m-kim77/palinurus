import { afterEach, describe, expect, it } from 'vitest';
import { runLock } from '../../src/lib/agent/runlock';

afterEach(() => runLock.set(false));

describe('runLock.tryTake', () => {
  it('takes the lock with the check, so a run that starts while the first awaits sees it taken', async () => {
    const release = runLock.tryTake();
    expect(release).toBeDefined();
    // The first run awaits (a new tab being opened); a chat that tries now is refused.
    await new Promise((r) => setTimeout(r, 0));
    expect(runLock.busy).toBe(true);
    expect(runLock.tryTake()).toBeUndefined();
    release!();
    expect(runLock.busy).toBe(false);
  });

  it('lets go only once, so a late release cannot clear a lock another run took since', () => {
    const first = runLock.tryTake()!;
    first();
    const second = runLock.tryTake()!;
    first();
    expect(runLock.busy).toBe(true);
    second();
    expect(runLock.busy).toBe(false);
  });
});
