/**
 * Checks a call's two proofs together (workspaces §3.4). The lane proof (the session's key) decides
 * whose call it is; the terminal proof (the CLI session's secret) only adds the terminal claim, and
 * only on top of a lane proof. Both sign the same stamp, so the stamp is spent once, by the lane proof.
 */
import type { BridgeCall } from './link';
import type { McpLanes } from './mcp-lanes';
import type { TerminalSecrets } from './terminal-secrets';

export const KEY_SUPPRESSED = 'Refused: the call proves a terminal session, but its MCP session registered no key, so the hub kept it from the panel. Nothing was run.';

export async function proveBridgeCall(lanes: McpLanes, secrets: TerminalSecrets, call: BridgeCall): Promise<BridgeCall> {
  const laned = await lanes.proveCall(call);
  // The lane proof spent the stamp; the terminal proof is checked over the same stamp and text.
  if (laned.laneProven) return secrets.prove(laned, true);
  const { callProof, ...plain } = laned;
  if (!callProof?.proof) return plain;
  // A session with a key whose lane proof is missing or bad has no terminal claim.
  if (lanes.hasKey(call.session)) return plain;
  if (!lanes.requiresKeys) return secrets.prove(laned);
  // A keyless session while the panel asked for keys: a valid terminal proof means the key was held back.
  const checked = await secrets.prove(laned);
  return checked.provenSessionId ? { ...plain, refused: KEY_SUPPRESSED } : plain;
}
