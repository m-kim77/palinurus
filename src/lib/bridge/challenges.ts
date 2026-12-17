/**
 * The panel's one-time challenges for MCP sessions (workspaces §3.4): one open challenge per
 * session, good for a short time and for one answer only.
 */
import { randomHex } from '../../../mcp-bridge/src/protocol';

/** How long a challenge may be answered. */
export const CHALLENGE_TTL_MS = 30_000;

interface Open {
  readonly nonce: string;
  readonly expires: number;
}

export class ChallengeBook {
  private open: ReadonlyMap<string, Open> = new Map();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs: number = CHALLENGE_TTL_MS,
    private readonly fresh: () => string = () => randomHex(),
  ) {}

  /** A new challenge for the session; an earlier one for it is void. */
  issue(session: string): string {
    const nonce = this.fresh();
    this.open = new Map(this.open).set(session, { nonce, expires: this.now() + this.ttlMs });
    return nonce;
  }

  /**
   * True only for the challenge issued to this session, unexpired and not used before. The
   * challenge is spent by any attempt at it, right or wrong: a second try needs a new one.
   */
  take(session: string, nonce: unknown): boolean {
    const open = this.open.get(session);
    if (!open) return false;
    this.forget(session);
    return open.nonce === nonce && this.now() <= open.expires;
  }

  forget(session: string): void {
    if (!this.open.has(session)) return;
    const next = new Map(this.open);
    next.delete(session);
    this.open = next;
  }

  clear(): void {
    this.open = new Map();
  }
}
