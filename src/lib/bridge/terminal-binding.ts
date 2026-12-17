/**
 * Which terminal session a call may speak for. The session id a call carries comes unverified from
 * the MCP server's environment, so a lane that names another session's id must not get that
 * session's permissions. A lane speaks for a terminal session only when its MCP process proved it
 * holds the session's secret (see makeTerminalProof): the helper made the secret, the panel got it
 * in `started`, and only that CLI's MCP server can read it. The proof is bound to the lane's own
 * connection and one-time challenge, so a proof cannot be moved to another lane.
 *
 * The first-claim binding this replaced (the first lane to name an id owned it) is gone. With the
 * proof it adds nothing against a spoof, since only the secret's holders can prove, and it would
 * lock out the holder itself: a CLI whose MCP server restarted comes back as a new lane with a
 * new key, and the old lane would keep the id until its grace time ended.
 */

/** A session id no terminal session has: a call that must be asked about, whoever it claims to be. */
export const REFUSED_SESSION_ID = '\u0000refused';

/** What a call's claimed terminal session id counts as once its lane's proof is known. */
export interface VerifiedSession {
  /** The id the call may use for permissions, records and audit; none when it named none or was refused. */
  sessionId?: string;
  /** The id to hand to confirmRiskyInForce: a refused claim becomes an unknown one, so the call is asked about. */
  confirmId?: string;
  refused?: string;
}

/**
 * `proven` is the terminal session the call's connection proved (none for an older MCP server, or
 * one without the secret). A claimed id counts only when it is the proven one. Any other id is not
 * used for permissions, records or audit (the panel may not know its own sessions yet when a call
 * arrives, so "not ours" is no proof either); it only goes to confirmRiskyInForce as an unknown id.
 */
export function verifyTerminalClaim(proven: string | undefined, claimed: string | undefined, own: readonly string[]): VerifiedSession {
  if (!claimed) return {};
  if (proven === claimed) return { sessionId: claimed, confirmId: claimed };
  if (!own.includes(claimed)) return { confirmId: claimed };
  const reason = proven ? 'its proof is for another terminal session' : 'no proof it belongs to this terminal session';
  return { confirmId: REFUSED_SESSION_ID, refused: reason };
}
