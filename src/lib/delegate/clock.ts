/** Timers for the run manager: the run's own clock, which stops while the run waits for a person (§4.7). */

export type TimerHandle = ReturnType<typeof setTimeout>;

/** The clock and timers used; tests use fake timers on the real ones. */
export interface Timers {
  now(): number;
  set(fn: () => void, ms: number): TimerHandle;
  clear(handle: TimerHandle): void;
}

export const realTimers: Timers = {
  now: () => Date.now(),
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle),
};

/**
 * A run's time limit that counts only while the run is not waiting: pause() for each wait that
 * starts and resume() for each that ends; the time left carries over. Fires `onExpire` once.
 */
export class RunClock {
  private left: number;
  private since = 0;
  private handle: TimerHandle | undefined;
  private paused = 0;
  private over = false;

  constructor(
    limitMs: number,
    private readonly onExpire: () => void,
    private readonly timers: Timers = realTimers,
  ) {
    this.left = limitMs;
    this.run();
  }

  pause(): void {
    if (this.over) return;
    if (this.paused++ === 0) this.halt();
  }

  resume(): void {
    if (this.over || this.paused === 0) return;
    if (--this.paused === 0) this.run();
  }

  stop(): void {
    this.over = true;
    this.halt();
  }

  /** Time left on the clock, in ms. */
  remaining(): number {
    return this.handle === undefined ? this.left : Math.max(0, this.left - (this.timers.now() - this.since));
  }

  private run(): void {
    this.since = this.timers.now();
    this.handle = this.timers.set(() => {
      this.handle = undefined;
      this.over = true;
      this.onExpire();
    }, this.left);
  }

  private halt(): void {
    if (this.handle === undefined) return;
    this.left = this.remaining();
    this.timers.clear(this.handle);
    this.handle = undefined;
  }
}
