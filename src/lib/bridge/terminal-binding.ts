/**
 * Which MCP lane may speak for which terminal session. The session id a call carries comes unverified from the
 * MCP server's environment, so a lane that names another session's id must not get that session's permissions.
 * Interim rule (a per-session secret from the helper replaces it): the first lane to claim an id owns it.
 */
import type { LaneId } from '../lane';

export type ClaimResult = { readonly ok: true; readonly sessionId: string } | { readonly ok: false; readonly reason: string };

export class TerminalIdBindings {
  private readonly laneOf = new Map<string, LaneId>();
  private readonly idOf = new Map<LaneId, string>();

  /** The lane claims `sessionId`. Refused when the lane already holds another id, or another lane holds this one. */
  claim(lane: LaneId, sessionId: string): ClaimResult {
    const mine = this.idOf.get(lane);
    if (mine !== undefined && mine !== sessionId) {
      return { ok: false, reason: 'this lane already speaks for another terminal session' };
    }
    const owner = this.laneOf.get(sessionId);
    if (owner !== undefined && owner !== lane) {
      return { ok: false, reason: 'another lane already speaks for this terminal session' };
    }
    this.laneOf.set(sessionId, lane);
    this.idOf.set(lane, sessionId);
    return { ok: true, sessionId };
  }

  /** The lane ended: its id is free again. */
  releaseLane(lane: LaneId): void {
    const id = this.idOf.get(lane);
    this.idOf.delete(lane);
    if (id !== undefined && this.laneOf.get(id) === lane) this.laneOf.delete(id);
  }

  /** The terminal session ended: no lane speaks for it any more. */
  releaseSession(sessionId: string): void {
    const lane = this.laneOf.get(sessionId);
    this.laneOf.delete(sessionId);
    if (lane !== undefined && this.idOf.get(lane) === sessionId) this.idOf.delete(lane);
  }
}

/** A session id no terminal session has: a call that must be asked about, whoever it claims to be. */
export const REFUSED_SESSION_ID = '\u0000refused';

/** What a call's claimed terminal session id counts as once its lane is known. */
export interface VerifiedSession {
  /** The id the call may use for permissions, records and audit; none when it named none or was refused. */
  sessionId?: string;
  /** The id to hand to confirmRiskyInForce: a refused claim becomes an unknown one, so the call is asked about. */
  confirmId?: string;
  refused?: string;
}

/** Binds a claimed own-terminal id to the lane; any other id is left to the callers' own unknown-id handling. */
export function verifyTerminalClaim(bindings: TerminalIdBindings, lane: LaneId | undefined, claimed: string | undefined, own: readonly string[]): VerifiedSession {
  if (!claimed || !own.includes(claimed)) return { sessionId: claimed, confirmId: claimed };
  if (!lane) return { confirmId: REFUSED_SESSION_ID, refused: 'no lane to speak for the terminal session' };
  const r = bindings.claim(lane, claimed);
  return r.ok ? { sessionId: claimed, confirmId: claimed } : { confirmId: REFUSED_SESSION_ID, refused: r.reason };
}
