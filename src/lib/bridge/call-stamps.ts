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

  /** Whether the stamp is well-formed, recent and not spent. Spends nothing. */
  isFresh(stamp: unknown, now: number): stamp is string {
    return validCallStamp(stamp) && Math.abs(now - callStampTime(stamp)) <= CALL_PROOF_WINDOW_MS && !this.seen.has(stamp);
  }

  /**
   * Spends the stamp: true once, false for a stamp that is not fresh (also one spent while the
   * caller was checking its proof). Call it only after the proof checked, so a forged call cannot burn a real stamp.
   */
  spend(stamp: unknown, now: number): boolean {
    if (!this.isFresh(stamp, now)) return false;
    const recent = [...this.seen].filter(([, madeAt]) => Math.abs(now - madeAt) <= CALL_PROOF_WINDOW_MS);
    this.seen = new Map(recent).set(stamp, callStampTime(stamp));
    return true;
  }
}

/** The arguments a proof covers, from their exact text: an object, or nothing. */
export function parseArgsText(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
