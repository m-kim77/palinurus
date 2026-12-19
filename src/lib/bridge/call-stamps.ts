/**
 * One-time stamps of proven calls (terminal and lane call proofs): a stamp is good while it is
 * inside the window and for one call only. A book remembers the stamps it has spent for as long as
 * they could still pass the window check, so memory stays small and a replay is always refused.
 */
import { callStampTime, validCallStamp } from '../../../mcp-bridge/src/protocol';

/** How far a call's stamp may be from now, either way. A stamp is refused outside it, and remembered inside it. */
export const CALL_PROOF_WINDOW_MS = 2 * 60_000;

export class StampBook {
  /** Stamps spent and still inside the window, with when each was made. */
  private seen: ReadonlyMap<string, number> = new Map();
  /**
   * The newest cutoff ever used to forget stamps: a stamp made before it is refused even if the wall
   * clock has since gone back and it would look recent again (its spent record may be gone).
   */
  private floor = Number.NEGATIVE_INFINITY;

  /** Whether the stamp is well-formed, recent and not spent. Spends nothing. */
  isFresh(stamp: unknown, now: number): stamp is string {
    return validCallStamp(stamp) && callStampTime(stamp) >= this.floor && Math.abs(now - callStampTime(stamp)) <= CALL_PROOF_WINDOW_MS && !this.seen.has(stamp);
  }

  /**
   * Spends the stamp: true once, false for a stamp that is not fresh (also one spent while the
   * caller was checking its proof). Call it only after the proof checked, so a forged call cannot burn a real stamp.
   */
  spend(stamp: unknown, now: number): boolean {
    if (!this.isFresh(stamp, now)) return false;
    // Only stamps that went too old are forgotten; a clock that went back must not make spent ones fresh again.
    this.floor = Math.max(this.floor, now - CALL_PROOF_WINDOW_MS);
    const recent = [...this.seen].filter(([, madeAt]) => madeAt >= this.floor);
    this.seen = new Map(recent).set(stamp, callStampTime(stamp));
    return true;
  }
}

/** The panel's one stamp book: a call's stamp is spent once whether its terminal proof or its lane proof carried it. */
export const callStamps = new StampBook();

/** The arguments a proof covers, from their exact text: an object, or nothing. */
export function parseArgsText(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
