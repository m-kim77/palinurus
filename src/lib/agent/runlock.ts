/**
 * Who may act now (workspaces §5.1). A workspace (a lane's tab group) holds a lock of its own, so two
 * workspaces run at once and the calls of one workspace go one after another. The automation
 * features that drive the panel's target tab as a whole (site tests, autopilot, aptitude, resend)
 * hold the lock of everything: while one of them runs no workspace may start, and while any workspace
 * runs none of them may start.
 */
type Listener = (busy: boolean) => void;

/** The run is waiting for a workspace's lock: undefined when the whole panel is held, 'cancelled' when the signal fired first. */
export type TakeResult = (() => void) | undefined | 'cancelled';

let everything = false;
/** The workspaces whose lock is held. */
const held = new Set<string>();
/** Takers waiting for a held workspace, first come first served. */
const waiting = new Map<string, Array<() => void>>();
const listeners = new Set<Listener>();

const anyBusy = () => everything || held.size > 0;
const notify = () => {
  const b = anyBusy();
  for (const l of [...listeners]) l(b);
};

/** The function that lets go of `key` once: the next waiter gets it with no gap, else it is free. */
function holdOnce(key: string): () => void {
  let live = true;
  return () => {
    if (!live) return;
    live = false;
    const next = waiting.get(key)?.shift();
    if (next) return next();
    waiting.delete(key);
    held.delete(key);
    notify();
  };
}

export const runLock = {
  /** Something runs anywhere in the panel. */
  get busy() {
    return anyBusy();
  },
  /** How many workspaces (or the whole panel) hold a lock now. */
  get activeCount() {
    return held.size + (everything ? 1 : 0);
  },
  /** Something that would overlap the workspace `key` runs: the whole panel is held, or that workspace is. */
  busyFor(key: string) {
    return everything || held.has(key);
  },
  /** Holds (or lets go of) the whole panel; for the features that drive the target tab outside any workspace. */
  set(b: boolean) {
    if (everything === b) return;
    everything = b;
    notify();
  },
  /**
   * Takes the lock now, in the same step as the check, or returns undefined when it is taken. With a
   * workspace `key` it is that workspace's; without, the whole panel's. The returned function lets go once;
   * nothing awaited between check and take can slip in.
   */
  tryTake(key?: string): (() => void) | undefined {
    if (key === undefined) {
      if (anyBusy()) return undefined;
      runLock.set(true);
      let live = true;
      return () => {
        if (!live) return;
        live = false;
        runLock.set(false);
      };
    }
    if (runLock.busyFor(key)) return undefined;
    held.add(key);
    notify();
    return holdOnce(key);
  },
  /**
   * Takes the workspace's lock, waiting its turn behind the calls already in it. Undefined at once when the
   * whole panel is held (a run that does not belong to a workspace); 'cancelled' when `signal` fires while it waits.
   */
  async take(key: string, signal?: AbortSignal): Promise<TakeResult> {
    if (everything) return undefined;
    if (signal?.aborted) return 'cancelled';
    if (!held.has(key)) {
      held.add(key);
      notify();
      return holdOnce(key);
    }
    return new Promise<TakeResult>((resolve) => {
      const queue = waiting.get(key) ?? [];
      waiting.set(key, queue);
      const turn = () => {
        signal?.removeEventListener('abort', cancel);
        resolve(holdOnce(key));
      };
      const cancel = () => {
        const at = queue.indexOf(turn);
        if (at < 0) return;
        queue.splice(at, 1);
        resolve('cancelled');
      };
      queue.push(turn);
      signal?.addEventListener('abort', cancel, { once: true });
    });
  },
  subscribe(l: Listener) {
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  },
};
