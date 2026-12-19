/**
 * A delegated run acts in the browser, so it counts as running in the panel (runlock.ts): it holds a lock of its own for its
 * whole life, and a whole-panel job (site tests, autopilot, aptitude, resend, automation) cannot start beside it. The key is
 * the run's, not the requester's workspace: the requester's own lock is held only while it starts the run and calls on.
 */
import { runLock } from '../agent/runlock';
import type { DelegateTabs } from './context';

const keyOf = (run: string) => `delegate:${run}`;

/** The tabs of `inner`, with the run lock held from before the lease until the run's tabs are given back. */
export function holdingRunLock(inner: DelegateTabs): DelegateTabs {
  const holds = new Map<string, () => void>();
  const drop = (run: string) => {
    holds.get(run)?.();
    holds.delete(run);
  };
  return {
    async lease(run, want) {
      // A whole-panel job holds the lock: the run does not start (taken in the same step as the check).
      const hold = runLock.tryTake(keyOf(run));
      if (!hold) throw new Error('Palinurus is busy: an automation run is using the browser in the side panel.');
      holds.set(run, hold);
      try {
        return await inner.lease(run, want);
      } catch (e) {
        drop(run);
        throw e;
      }
    },
    async release(run) {
      try {
        await inner.release(run);
      } finally {
        drop(run);
      }
    },
  };
}
