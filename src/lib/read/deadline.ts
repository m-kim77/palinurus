/**
 * load_all's hard time limit: every wait inside a round is cut to the time left, so a slow page
 * cannot stretch max_seconds by a round's worth of waiting.
 */
import { sleep } from '../timers';

/** Milliseconds left until `deadline` at time `now`, never below 0 and never above `cap`. */
export function remainingMs(deadline: number, now: number, cap = Number.POSITIVE_INFINITY): number {
  return Math.max(0, Math.min(cap, deadline - now));
}

/** What a bounded wait gives back: the value, or that the time ran out first. */
export type Bounded<T> = { done: true; value: T } | { done: false };

/**
 * Waits for `work` at most `ms`. Work still running when the time is up is left to finish on its
 * own (its result is ignored); a failure of the work is passed on.
 */
export async function within<T>(work: Promise<T>, ms: number, signal?: AbortSignal): Promise<Bounded<T>> {
  if (ms <= 0) {
    work.catch(() => {});
    return { done: false };
  }
  const timeUp = sleep(ms, signal).then((): Bounded<T> => ({ done: false }));
  const finished = work.then((value): Bounded<T> => ({ done: true, value }));
  const first = await Promise.race([finished, timeUp]);
  if (!first.done) work.catch(() => {});
  return first;
}
