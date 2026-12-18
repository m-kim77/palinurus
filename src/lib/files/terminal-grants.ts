/**
 * The folder rights a CLI session was started with (session-screen §6.3), kept by the helper's session id until its MCP
 * lane is proven to be that session's (bridge: terminal-secrets proof). Only then does the lane get them as its grant, so a
 * claim that was not proven never inherits another session's rights. Until then the lane has no grant and sees no folder.
 */
import { laneGrantOf, setLaneGrant, type LaneGrant } from './rights';

let grants: ReadonlyMap<string, LaneGrant> = new Map();
/** The lane each terminal session was first proven on. A lane id survives a reattach (same key, new hub session), a hub session does not. */
let owners: ReadonlyMap<string, string> = new Map();

/** Remembers (or with undefined forgets) what the session was started with. */
export function setTerminalGrant(sessionId: string, grant: LaneGrant | undefined): void {
  const next = new Map(grants);
  if (grant) next.set(sessionId, grant);
  else next.delete(sessionId);
  grants = next;
  // A session that ended (or was forgotten) leaves no owner behind.
  if (!grant && owners.has(sessionId)) {
    const rest = new Map(owners);
    rest.delete(sessionId);
    owners = rest;
  }
}

/**
 * Whether `laneId` may count as the terminal session's lane. The first lane proven for a session owns it; a proof of the
 * same session on another lane is refused while the owner lives (a hostile hub replaying a CLI's call from its own session),
 * and passes again once the owner is gone (the CLI's MCP process restarted with a new key, so a new lane).
 */
export function claimTerminalLane(laneId: string, sessionId: string, isLive: (lane: string) => boolean): boolean {
  const owner = owners.get(sessionId);
  if (owner !== undefined && owner !== laneId && isLive(owner)) return false;
  if (owner !== laneId) owners = new Map(owners).set(sessionId, laneId);
  return true;
}

export const terminalGrantOf = (sessionId: string): LaneGrant | undefined => grants.get(sessionId);

/**
 * Sets the lane's grant from its proven terminal session's start rights. A lane that already has a grant keeps it, so
 * calling this on every call changes nothing after the first.
 */
export function grantProvenTerminalLane(laneId: string, provenSessionId: string): void {
  const grant = grants.get(provenSessionId);
  if (grant && !laneGrantOf(laneId)) setLaneGrant(laneId, grant);
}
