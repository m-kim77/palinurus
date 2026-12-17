/**
 * The folder rights a CLI session was started with (session-screen §6.3), kept by the helper's session id until its MCP
 * lane is proven to be that session's (bridge: terminal-secrets proof). Only then does the lane get them as its grant, so a
 * claim that was not proven never inherits another session's rights. Until then the lane keeps the default of the panel's own
 * CLI sessions (every connected folder, read only: noGrantDefaultFor).
 */
import { laneGrantOf, setLaneGrant, type LaneGrant } from './rights';

let grants: ReadonlyMap<string, LaneGrant> = new Map();

/** Remembers (or with undefined forgets) what the session was started with. */
export function setTerminalGrant(sessionId: string, grant: LaneGrant | undefined): void {
  const next = new Map(grants);
  if (grant) next.set(sessionId, grant);
  else next.delete(sessionId);
  grants = next;
}

export const terminalGrantOf = (sessionId: string): LaneGrant | undefined => grants.get(sessionId);

/**
 * Sets the lane's grant from its proven terminal session's start rights. A lane that already has a grant keeps it, so
 * calling this on every call changes nothing after the first. A session started without a project has none: its lane keeps the default.
 */
export function grantProvenTerminalLane(laneId: string, provenSessionId: string): void {
  const grant = grants.get(provenSessionId);
  if (grant && !laneGrantOf(laneId)) setLaneGrant(laneId, grant);
}
