/**
 * The secrets of the CLI sessions this panel started, for proving which MCP lane belongs to which
 * terminal session. The helper makes one per session, sends it in `started` (and in `hello` to a
 * panel that opened later) and writes it to the session's private folder for the CLI's MCP server.
 * Memory only: never stored, logged, shown or put into a message. A session's secret goes when
 * the session ends, and a panel that closes loses them all.
 */
import type { BridgeCall } from './link';
import { validTerminalSecret, verifyCallProof } from '../../../mcp-bridge/src/protocol';
import { CALL_PROOF_WINDOW_MS, callStamps, parseArgsText, StampBook } from './call-stamps';

export { CALL_PROOF_WINDOW_MS };

/** What a call carries to prove it is for a terminal session (see makeCallProof). */
export interface CallProof {
  /** The hub session the call came in on (the one its lane proof signs). */
  readonly session: string;
  readonly terminalId: string;
  readonly stamp: string;
  readonly name: string;
  readonly argsText: string;
  readonly proof: string;
}

export class TerminalSecrets {
  private secrets: ReadonlyMap<string, string> = new Map();
  /** Stamps of proven calls: a proof is good for one call. Shared with the lane proofs (see callStamps). */
  constructor(private readonly stamps: StampBook = new StampBook()) {}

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
   * that session's secret over exactly this hub session, terminal session, stamp, tool and argument text, the stamp is
   * recent and not used before (`stampSpent`: this very call's lane proof just spent it). False for a session the panel did not start, or has forgotten.
   * A stamp counts as used only once its proof checked, so a forged one cannot burn a real one.
   */
  async verifyCall(call: CallProof, now: number = Date.now(), stampSpent = false): Promise<boolean> {
    const secret = this.secrets.get(call.terminalId);
    if (secret === undefined || (!stampSpent && !this.stamps.isFresh(call.stamp, now))) return false;
    if (!(await verifyCallProof(secret, call.session, call.terminalId, call.stamp, call.name, call.argsText, call.proof))) return false;
    // Another copy of the same call may have been proven while this one was checked.
    return stampSpent || this.stamps.spend(call.stamp, now);
  }

  /**
   * The call with its proof checked: proven, it names its terminal session for sure and its
   * arguments are the ones the proof covers (what the hub passed as `args` is ignored). Unproven,
   * or with arguments that are not an object, it is the call without the proof, a call that
   * claims a session it cannot prove, which the panel treats as no claim.
   */
  async prove(call: BridgeCall, stampSpent = false): Promise<BridgeCall> {
    const { callProof, ...plain } = call;
    if (!callProof?.proof || !call.sessionId) return plain;
    const proven = await this.verifyCall({ session: call.session, terminalId: call.sessionId, stamp: callProof.stamp, name: call.name, argsText: callProof.argsText, proof: callProof.proof }, Date.now(), stampSpent);
    const args = proven ? parseArgsText(callProof.argsText) : undefined;
    return args ? { ...plain, args, provenSessionId: call.sessionId } : plain;
  }
}

/** The panel's secrets: terminal-client.ts fills them, the bridge reads them. */
export const terminalSecrets = new TerminalSecrets(callStamps);
