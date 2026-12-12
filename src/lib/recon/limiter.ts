/**
 * How fast and how often resend_request may send. One limiter is shared by every caller (the chat
 * and each MCP client), so a burst from several clients still keeps to the user's rate; the cap is
 * counted per conversation or MCP session. Pure: the clock and the sleep are passed in.
 */

export const RESEND_PER_SECOND_DEFAULT = 2;
export const RESEND_PER_SECOND_MIN = 1;
export const RESEND_PER_SECOND_MAX = 10;
export const RESEND_CAP_DEFAULT = 200;
export const RESEND_CAP_MIN = 1;
export const RESEND_CAP_MAX = 1000;
const MS_PER_SECOND = 1000;

function clampInt(v: unknown, fallback: number, min: number, max: number): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : fallback;
  return Math.min(max, Math.max(min, n));
}

/** Resends per second, as the setting `resendPerSecond` allows. */
export function clampPerSecond(v: unknown): number {
  return clampInt(v, RESEND_PER_SECOND_DEFAULT, RESEND_PER_SECOND_MIN, RESEND_PER_SECOND_MAX);
}

/** Resends per conversation or MCP session, as the setting `resendCap` allows. */
export function clampCap(v: unknown): number {
  return clampInt(v, RESEND_CAP_DEFAULT, RESEND_CAP_MIN, RESEND_CAP_MAX);
}

export interface SlotState {
  /** The earliest time the next send may start. */
  readonly nextAt: number;
}

/** When the next send may start, and the state after it is booked. Unused time is not banked. */
export function reserveSlot(state: SlotState, now: number, perSecond: number): { waitMs: number; state: SlotState } {
  const start = Math.max(now, state.nextAt);
  return { waitMs: start - now, state: { nextAt: start + MS_PER_SECOND / perSecond } };
}

export interface LimiterClock {
  now(): number;
  /** Resolves after `ms`, rejects when `signal` aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export interface LimitOptions {
  perSecond: number;
  cap: number;
}

export type Acquired = { ok: true; waitedMs: number } | { ok: false; reason: string };

export interface ResendLimiter {
  /** Waits for this caller's turn and counts the send; refuses one past the cap or a stopped wait. */
  acquire(key: object, opts: LimitOptions, signal?: AbortSignal): Promise<Acquired>;
  /** How many sends this caller has left. */
  remaining(key: object, cap: number): number;
}

export function capReason(cap: number): string {
  return `Not sent: this conversation or MCP session reached its limit of ${cap} resend${cap === 1 ? '' : 's'} (Settings → Developer features). Tell the user; a new conversation or session starts a new count.`;
}

export function createResendLimiter(clock: LimiterClock): ResendLimiter {
  let slot: SlotState = { nextAt: 0 };
  // Keyed by the caller's conversation object: a finished conversation takes its count with it.
  const used = new WeakMap<object, number>();
  const count = (key: object) => used.get(key) ?? 0;

  return {
    remaining: (key, cap) => Math.max(0, cap - count(key)),
    async acquire(key, opts, signal) {
      if (count(key) >= opts.cap) return { ok: false, reason: capReason(opts.cap) };
      // Booked before waiting, so callers that arrive together queue in order.
      const booked = reserveSlot(slot, clock.now(), opts.perSecond);
      slot = booked.state;
      used.set(key, count(key) + 1);
      try {
        await clock.sleep(booked.waitMs, signal);
        if (signal?.aborted) throw new Error('aborted');
        return { ok: true, waitedMs: booked.waitMs };
      } catch {
        used.set(key, Math.max(0, count(key) - 1));
        // The latest booking was given up: the next caller need not wait for it.
        if (slot === booked.state) slot = { nextAt: Math.max(clock.now(), booked.state.nextAt - MS_PER_SECOND / opts.perSecond) };
        return { ok: false, reason: 'Not sent: the call was stopped while it waited for its turn.' };
      }
    },
  };
}

/** The real clock. */
export const systemClock: LimiterClock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(new Error('aborted'));
      if (ms <= 0) return resolve();
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error('aborted'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    }),
};

/** The one limiter every resend goes through. */
export const resendLimiter = createResendLimiter(systemClock);
