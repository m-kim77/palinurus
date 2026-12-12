import { describe, expect, it } from 'vitest';
import { clampCap, clampPerSecond, createResendLimiter, reserveSlot, RESEND_CAP_DEFAULT, RESEND_PER_SECOND_DEFAULT } from '../../src/lib/recon/limiter';

/** A clock that moves only when a sleeper is woken by advance(). */
function fakeClock() {
  let now = 1_000;
  const sleepers: { at: number; wake: () => void }[] = [];
  return {
    now: () => now,
    sleep: (ms: number, signal?: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        if (ms <= 0) return resolve();
        const s = { at: now + ms, wake: resolve };
        sleepers.push(s);
        signal?.addEventListener('abort', () => {
          sleepers.splice(sleepers.indexOf(s), 1);
          reject(new Error('aborted'));
        });
      }),
    async advance(ms: number) {
      now += ms;
      for (const s of sleepers.filter((x) => x.at <= now)) {
        sleepers.splice(sleepers.indexOf(s), 1);
        s.wake();
      }
      await Promise.resolve();
      await Promise.resolve();
    },
    pending: () => sleepers.length,
  };
}

describe('resend settings clamping', () => {
  it('defaults to 2 per second and clamps to 1–10', () => {
    expect(clampPerSecond(undefined)).toBe(RESEND_PER_SECOND_DEFAULT);
    expect(RESEND_PER_SECOND_DEFAULT).toBe(2);
    expect(clampPerSecond(0)).toBe(1);
    expect(clampPerSecond(50)).toBe(10);
    expect(clampPerSecond(3.7)).toBe(3);
    expect(clampPerSecond('fast')).toBe(2);
  });

  it('defaults the cap to 200 and clamps it to 1–1000', () => {
    expect(clampCap(undefined)).toBe(RESEND_CAP_DEFAULT);
    expect(RESEND_CAP_DEFAULT).toBe(200);
    expect(clampCap(-5)).toBe(1);
    expect(clampCap(99_999)).toBe(1000);
  });
});

describe('reserveSlot', () => {
  it('lets the first send go at once and spaces the next ones by 1/rate', () => {
    const a = reserveSlot({ nextAt: 0 }, 1000, 2);
    expect(a.waitMs).toBe(0);
    const b = reserveSlot(a.state, 1000, 2);
    expect(b.waitMs).toBe(500);
    const c = reserveSlot(b.state, 1100, 2);
    expect(c.waitMs).toBe(900);
  });

  it('does not bank unused time: a send after a long pause waits nothing and the one after waits a full interval', () => {
    const a = reserveSlot({ nextAt: 0 }, 1000, 4);
    const b = reserveSlot(a.state, 60_000, 4);
    expect(b.waitMs).toBe(0);
    expect(reserveSlot(b.state, 60_000, 4).waitMs).toBe(250);
  });
});

describe('createResendLimiter', () => {
  it('queues a burst so no more than perSecond sends start in any second, across callers', async () => {
    const clock = fakeClock();
    const limiter = createResendLimiter(clock);
    const a = {};
    const b = {};
    const started: number[] = [];
    const runs = [a, b, a, b, a].map((key) => limiter.acquire(key, { perSecond: 2, cap: 200 }).then((r) => (r.ok ? started.push(clock.now()) : 0)));
    await clock.advance(0);
    expect(started).toEqual([1000]);
    for (let i = 0; i < 4; i++) await clock.advance(500);
    await Promise.all(runs);
    expect(started).toEqual([1000, 1500, 2000, 2500, 3000]);
  });

  it('refuses a send past the cap of its own session only, and says so', async () => {
    const clock = fakeClock();
    const limiter = createResendLimiter(clock);
    const chat = {};
    const other = {};
    const first = await limiter.acquire(chat, { perSecond: 10, cap: 1 });
    expect(first.ok).toBe(true);
    const second = await limiter.acquire(chat, { perSecond: 10, cap: 1 });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.reason).toMatch(/limit of 1 resend/);
    expect(limiter.remaining(chat, 1)).toBe(0);
    const p = limiter.acquire(other, { perSecond: 10, cap: 1 });
    await clock.advance(100);
    expect((await p).ok).toBe(true);
  });

  it('gives the slot back when the wait is stopped, so a stopped call does not count', async () => {
    const clock = fakeClock();
    const limiter = createResendLimiter(clock);
    const key = {};
    await limiter.acquire(key, { perSecond: 1, cap: 2 });
    const ctrl = new AbortController();
    const waiting = limiter.acquire(key, { perSecond: 1, cap: 2 }, ctrl.signal);
    ctrl.abort();
    const r = await waiting;
    expect(r.ok).toBe(false);
    expect(limiter.remaining(key, 2)).toBe(1);
  });

  it('gives the time back too when the latest booking is stopped', async () => {
    const clock = fakeClock();
    const limiter = createResendLimiter(clock);
    await limiter.acquire({}, { perSecond: 1, cap: 10 });
    const ctrl = new AbortController();
    const waiting = limiter.acquire({}, { perSecond: 1, cap: 10 }, ctrl.signal);
    ctrl.abort();
    await waiting;
    await clock.advance(1000);
    const next = await limiter.acquire({}, { perSecond: 1, cap: 10 });
    expect(next.ok && next.waitedMs).toBe(0);
  });
});
