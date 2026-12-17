/**
 * The secrets of the CLI sessions this panel started, for proving which MCP lane belongs to which
 * terminal session. The helper makes one per session, sends it in `started` (and in `hello` to a
 * panel that opened later) and writes it to the session's private folder for the CLI's MCP server.
 * Memory only: never stored, logged, shown or put into a message. A session's secret goes when
 * the session ends, and a panel that closes loses them all.
 */
import type { BridgeCall } from './link';
import { callStampTime, validCallStamp, validTerminalSecret, verifyCallProof } from '../../../mcp-bridge/src/protocol';

/** How far a call's stamp may be from now, either way. A stamp is refused outside it, and remembered inside it. */
export const CALL_PROOF_WINDOW_MS = 2 * 60_000;

/** What a call carries to prove it is for a terminal session (see makeCallProof). */
export interface CallProof {
  readonly terminalId: string;
  readonly stamp: string;
  readonly name: string;
  readonly argsText: string;
  readonly proof: string;
}

export class TerminalSecrets {
  private secrets: ReadonlyMap<string, string> = new Map();
  /** Stamps of proven calls still inside the window, with when each was made: a proof is good for one call. */
  private seen: ReadonlyMap<string, number> = new Map();

  /** Keeps the secret of a session the panel learned of. A malformed one is ignored. */
  set(sessionId: string, secret: unknown): void {
    if (!sessionId || !validTerminalSecret(secret)) return;
    this.secrets = new Map(this.secrets).set(sessionId, secret);
  }

  forget(sessionId: string): void {
    if (!this.secrets.has(sessionId)) return;
    const next = new Map(this.secrets);
    next.delete(sessionId);
    this.secrets = next;
  }

  /** Keeps only the secrets of these sessions (the helper's list of running ones). */
  retain(sessionIds: readonly string[]): void {
    const keep = new Map([...this.secrets].filter(([id]) => sessionIds.includes(id)));
    if (keep.size !== this.secrets.size) this.secrets = keep;
  }

  clear(): void {
    this.secrets = new Map();
  }

  has(sessionId: string): boolean {
    return this.secrets.has(sessionId);
  }

  /**
   * Whether the call is proven to come from the terminal session it names: its proof is made with
   * that session's secret over exactly this session, stamp, tool and argument text, the stamp is
   * recent and not used before. False for a session the panel did not start, or has forgotten.
   * A stamp counts as used only once its proof checked, so a forged one cannot burn a real one.
   */
  async verifyCall(call: CallProof, now: number = Date.now()): Promise<boolean> {
    const secret = this.secrets.get(call.terminalId);
    if (secret === undefined || !validCallStamp(call.stamp)) return false;
    if (Math.abs(now - callStampTime(call.stamp)) > CALL_PROOF_WINDOW_MS || this.seen.has(call.stamp)) return false;
    if (!(await verifyCallProof(secret, call.terminalId, call.stamp, call.name, call.argsText, call.proof))) return false;
    // Another copy of the same call may have been proven while this one was checked.
    if (this.seen.has(call.stamp)) return false;
    const recent = [...this.seen].filter(([, madeAt]) => Math.abs(now - madeAt) <= CALL_PROOF_WINDOW_MS);
    this.seen = new Map(recent).set(call.stamp, callStampTime(call.stamp));
    return true;
  }

  /**
   * The call with its proof checked: proven, it names its terminal session for sure and its
   * arguments are the ones the proof covers (what the hub passed as `args` is ignored). Unproven,
   * or with arguments that are not an object, it is the call without the proof, a call that
   * claims a session it cannot prove, which the panel treats as no claim.
   */
  async prove(call: BridgeCall): Promise<BridgeCall> {
    const { callProof, ...plain } = call;
    if (!callProof || !call.sessionId) return plain;
    const proven = await this.verifyCall({ terminalId: call.sessionId, stamp: callProof.stamp, name: call.name, argsText: callProof.argsText, proof: callProof.proof });
    const args = proven ? parseArgs(callProof.argsText) : undefined;
    return args ? { ...plain, args, provenSessionId: call.sessionId } : plain;
  }
}

/** The panel's secrets: terminal-client.ts fills them, the bridge reads them. */
export const terminalSecrets = new TerminalSecrets();

function parseArgs(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
