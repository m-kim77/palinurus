import { describe, expect, it } from 'vitest';
import { CALL_PROOF_WINDOW_MS, StampBook } from '../../src/lib/bridge/call-stamps';
import { randomHex } from '../../mcp-bridge/src/protocol';

const stampAt = (ms: number) => `${ms}.${randomHex(16)}`;
const T0 = 1_766_000_000_000;

describe('StampBook', () => {
  it('spends a fresh stamp once', () => {
    const book = new StampBook();
    const stamp = stampAt(T0);
    expect(book.spend(stamp, T0)).toBe(true);
    expect(book.spend(stamp, T0)).toBe(false);
  });

  it('still refuses a spent stamp after the wall clock moved forward and then back', () => {
    const book = new StampBook();
    const spent = stampAt(T0);
    expect(book.spend(spent, T0)).toBe(true);
    // The clock jumps forward past the window: another spend prunes the first stamp.
    const later = T0 + 10 * CALL_PROOF_WINDOW_MS;
    expect(book.spend(stampAt(later), later)).toBe(true);
    // The clock goes back: the old stamp is inside ±window of it again, but it was already forgotten once.
    expect(book.isFresh(spent, T0)).toBe(false);
    expect(book.spend(spent, T0)).toBe(false);
  });

  it('keeps a stamp from the future of a rewound clock spent until the clock catches up', () => {
    const book = new StampBook();
    const ahead = stampAt(T0 + CALL_PROOF_WINDOW_MS - 1000);
    expect(book.spend(ahead, T0 + CALL_PROOF_WINDOW_MS - 1000)).toBe(true);
    expect(book.spend(stampAt(T0), T0)).toBe(true);
    expect(book.spend(ahead, T0)).toBe(false);
  });
});
