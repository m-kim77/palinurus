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

describe('runLock per workspace (workspaces §5.1)', () => {
  it('lets two workspaces hold their locks at once', () => {
    const a = runLock.tryTake('lane-a');
    const b = runLock.tryTake('lane-b');
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(runLock.busyFor('lane-a')).toBe(true);
    expect(runLock.busyFor('lane-c')).toBe(false);
    a!();
    expect(runLock.busyFor('lane-a')).toBe(false);
    expect(runLock.busy).toBe(true);
    b!();
    expect(runLock.busy).toBe(false);
  });

  it('refuses a second holder in the same workspace', () => {
    const first = runLock.tryTake('lane-a')!;
    expect(runLock.tryTake('lane-a')).toBeUndefined();
    first();
    const again = runLock.tryTake('lane-a');
    expect(again).toBeDefined();
    again!();
  });

  it('keeps the whole-panel lock and the workspace locks out of each other’s way', () => {
    const lane = runLock.tryTake('lane-a')!;
    expect(runLock.tryTake()).toBeUndefined();
    lane();
    const all = runLock.tryTake()!;
    expect(runLock.busyFor('lane-z')).toBe(true);
    expect(runLock.tryTake('lane-z')).toBeUndefined();
    all();
    const z = runLock.tryTake('lane-z');
    expect(z).toBeDefined();
    z!();
  });

  it('serves the callers of one workspace one after another, in the order they asked', async () => {
    const order: string[] = [];
    const first = (await runLock.take('lane-a')) as () => void;
    const second = runLock.take('lane-a').then((r) => {
      order.push('second');
      return r as () => void;
    });
    const third = runLock.take('lane-a').then((r) => {
      order.push('third');
      return r as () => void;
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(order).toEqual([]);
    first();
    (await second)();
    (await third)();
    expect(order).toEqual(['second', 'third']);
    expect(runLock.busy).toBe(false);
  });

  it('does not make another workspace wait for a held one', async () => {
    const held = (await runLock.take('lane-a')) as () => void;
    const other = await runLock.take('lane-b');
    expect(typeof other).toBe('function');
    (other as () => void)();
    held();
  });

  it('drops a waiter whose call is cancelled, without freeing the lock for others early', async () => {
    const held = (await runLock.take('lane-a')) as () => void;
    const ctrl = new AbortController();
    const waiting = runLock.take('lane-a', ctrl.signal);
    ctrl.abort();
    expect(await waiting).toBe('cancelled');
    expect(runLock.busyFor('lane-a')).toBe(true);
    held();
    expect(runLock.busy).toBe(false);
  });

  it('is refused at once, not queued, while the whole panel is held', async () => {
    runLock.set(true);
    expect(await runLock.take('lane-a')).toBeUndefined();
  });

  it('tells subscribers when anything is held or free', () => {
    const seen: boolean[] = [];
    const off = runLock.subscribe((b) => seen.push(b));
    const a = runLock.tryTake('lane-a')!;
    a();
    off();
    expect(seen).toEqual([true, false]);
  });
});
