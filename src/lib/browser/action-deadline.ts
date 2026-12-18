/**
 * The time limit of one browser action (workspaces §5.3): 30 s from its start until the result is
 * read, measured here in the panel and not by anything in the page. Waits for the user (approval,
 * help) pause the clock and have deadlines of their own.
 */
export const ACTION_TIMEOUT_MS = 30_000;
/** After this long a background tab counts as slow and the panel shows what it waits for. */
export const SLOW_AFTER_MS = 8_000;

/** Pauses the action's clock while it waits for a person. */
export interface ActionClock {
  /** Runs `waiting` (an approval or help wait) with the clock stopped. */
  whilePaused<T>(waiting: () => Promise<T>): Promise<T>;
}

export type Timed<T> =
  | { status: 'ok'; value: T }
  | { status: 'aborted' }
  | { status: 'timeout'; elapsedMs: number }
  /** Ended early by `cut` (the tab turned out frozen or discarded): not a timeout, the action's outcome is just as unknown. */
  | { status: 'cut'; why: string; elapsedMs: number };

export interface TimedOptions {
  ms?: number;
  slowAfterMs?: number;
  /** The action got slow: still running after `slowAfterMs` of its own time. */
  onSlow?: (elapsedMs: number, cut: (why: string) => void) => void;
  /** Fires when the limit passes; the work's signal is aborted with it. */
  onTimeout?: (elapsedMs: number) => void;
}

/**
 * Runs `work` under the limit. It resolves once, either with the work's value or as a timeout; a
 * result that comes after the timeout is dropped (`live()` is false then, for work that wants to know).
 * `work` gets a signal that fires on the timeout and when `signal` does.
 */
export function timed<T>(work: (clock: ActionClock, signal: AbortSignal, live: () => boolean) => Promise<T>, signal: AbortSignal | undefined, opts: TimedOptions = {}): Promise<Timed<T>> {
  const limit = opts.ms ?? ACTION_TIMEOUT_MS;
  const slowAfter = opts.slowAfterMs ?? SLOW_AFTER_MS;
  const ctrl = new AbortController();
  if (signal?.aborted) return Promise.resolve({ status: 'aborted' });
  let abortTimer: ReturnType<typeof setTimeout> | undefined;
  const relay = () => {
    ctrl.abort();
    // Let cooperative work finish its cancellation first. A stalled Chrome call
    // must never retain the lane lock, even while the clock is paused.
    abortTimer = setTimeout(() => {
      if (!over) finish({ status: 'aborted' });
    }, 0);
  };
  signal?.addEventListener('abort', relay, { once: true });

  let used = 0;
  let startedAt = Date.now();
  let paused = 0;
  let over = false;
  let slowSent = false;
  let limitTimer: ReturnType<typeof setTimeout> | undefined;
  let slowTimer: ReturnType<typeof setTimeout> | undefined;
  let finish: (r: Timed<T>) => void = () => undefined;

  const elapsed = () => used + (paused > 0 ? 0 : Date.now() - startedAt);
  const stopTimers = () => {
    clearTimeout(limitTimer);
    clearTimeout(slowTimer);
  };
  const arm = () => {
    limitTimer = setTimeout(() => {
      over = true;
      const e = elapsed();
      stopTimers();
      opts.onTimeout?.(e);
      ctrl.abort();
      finish({ status: 'timeout', elapsedMs: e });
    }, Math.max(0, limit - elapsed()));
    if (!slowSent && opts.onSlow) {
      slowTimer = setTimeout(() => {
        slowSent = true;
        opts.onSlow?.(elapsed(), (why) => {
          if (over) return;
          over = true;
          const e = elapsed();
          stopTimers();
          ctrl.abort();
          finish({ status: 'cut', why, elapsedMs: e });
        });
      }, Math.max(0, slowAfter - elapsed()));
    }
  };
  const clock: ActionClock = {
    async whilePaused<U>(waiting: () => Promise<U>): Promise<U> {
      if (paused === 0) {
        used += Date.now() - startedAt;
        stopTimers();
      }
      paused += 1;
      try {
        return await waiting();
      } finally {
        paused -= 1;
        if (paused === 0 && !over) {
          startedAt = Date.now();
          arm();
        }
      }
    },
  };

  return new Promise<Timed<T>>((resolve, reject) => {
    finish = (r) => {
      over = true;
      clearTimeout(abortTimer);
      signal?.removeEventListener('abort', relay);
      stopTimers();
      resolve(r);
    };
    arm();
    work(clock, ctrl.signal, () => !over).then(
      (value) => {
        if (!over) finish({ status: 'ok', value });
      },
      (error: unknown) => {
        if (over) return;
        over = true;
        clearTimeout(abortTimer);
        signal?.removeEventListener('abort', relay);
        stopTimers();
        reject(error);
      },
    );
  });
}
