/**
 * The secrets of the CLI sessions this panel started, for proving which MCP lane belongs to which
 * terminal session. The helper makes one per session, sends it in `started` (and in `hello` to a
 * panel that opened later) and writes it to the session's private folder for the CLI's MCP server.
 * Memory only: never stored, logged, shown or put into a message. A session's secret goes when
 * the session ends, and a panel that closes loses them all.
 */
import { validTerminalSecret, verifyTerminalProof } from '../../../mcp-bridge/src/protocol';

export class TerminalSecrets {
  private secrets: ReadonlyMap<string, string> = new Map();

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
   * Whether `proof` is made with this session's secret for exactly this challenge, hub session and
   * terminal session id. False for a session the panel did not start, or has forgotten.
   */
  async verify(sessionId: string, nonce: string, hubSession: string, proof: string): Promise<boolean> {
    const secret = this.secrets.get(sessionId);
    return secret !== undefined && verifyTerminalProof(secret, nonce, hubSession, sessionId, proof);
  }
}

/** The panel's secrets: terminal-client.ts fills them, the bridge reads them. */
export const terminalSecrets = new TerminalSecrets();
