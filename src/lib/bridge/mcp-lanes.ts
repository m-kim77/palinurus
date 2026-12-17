/**
 * MCP sessions and their lanes (workspaces §3.1, §3.4). The hub names each connection with a
 * session id that changes whenever the connection does; the lane is what lasts. A session whose
 * process registered a key and proved it holds the private half can get its old lane back after
 * its connection dropped, within the grace time. Anything else (no key, a failed or late proof, a
 * new process) gets a new lane. An explicit end cleans up at once; a drop waits for the grace time,
 * but only for a lane a proven key can take back: any other lane ends at once.
 *
 * Live MCP lanes are capped (MAX_MCP_LANES): past the cap a new session's first call is refused.
 *
 * Nothing here touches Chrome; the panel wires it to the bridge link and the tab scope.
 */
import { clientLabel, validSessionId, validSessionKey, validTerminalId, validTerminalProof, verifySessionAnswer } from '../../../mcp-bridge/src/protocol';
import { realTimers, type TimerHandle, type Timers } from '../delegate/clock';
import { BRIDGE_GRACE_MS } from '../delegate/limits';
import type { Lane, LaneId, LaneStore, TabId } from '../lane';
import { CHALLENGE_TTL_MS, ChallengeBook } from './challenges';
import type { TerminalProofClaim } from './link';

/** What a delegate run manager needs to hear (DelegateManager has these). Keyed by lane id. */
export interface SessionLifecycle {
  bridgeDropped(owner: string): void;
  bridgeReturned(owner: string): void;
  endSession(owner: string): void;
}

export type Verify = (key: string, nonce: string, session: string, signature: string) => Promise<boolean>;

/** Whether a proof was made with the terminal session's secret for this challenge and hub session. */
export type VerifyTerminal = (terminalId: string, nonce: string, session: string, proof: string) => Promise<boolean>;

export interface McpLanesDeps {
  store: LaneStore;
  /** Sends a challenge to the session's process (through the hub). */
  challenge: (session: string, nonce: string) => void;
  verify?: Verify;
  /** Checks a terminal-session proof against the secrets the panel holds; without it no claim is ever proven. */
  verifyTerminal?: VerifyTerminal;
  timers?: Timers;
  graceMs?: number;
  challengeTtlMs?: number;
  lifecycle?: SessionLifecycle;
  /** The lane ended: what the panel kept for it can go. `released` are its tabs, still open. */
  onEnded?: (lane: LaneId, released: readonly TabId[]) => void;
  /** The lane is back with a proven session: approvals given on the old connection do not carry over. */
  onReturned?: (lane: LaneId) => void;
  /**
   * An older connection of the lane's process, still open, no longer speaks for the lane (a newer
   * one proved the key first): its running and queued calls, and their approval cards, must stop.
   */
  onSuperseded?: (session: string) => void;
  /** Lanes or their bindings changed. */
  onChange?: () => void;
}

type Proof = 'none' | 'pending' | 'proven' | 'failed';

/** How many ended session ids are remembered, so a late call or register under one is refused. */
const RETIRED_KEPT = 256;

/** How long a call waits for its session's proof (a real answer takes milliseconds); then it gets a new lane. */
export const PROOF_WAIT_MS = 3000;

/** Live MCP lanes at most, those waiting for a return included. */
export const MAX_MCP_LANES = 8;

export const TOO_MANY_SESSIONS = `Palinurus already serves ${MAX_MCP_LANES} MCP sessions, the most it takes at once. End a session (exit its MCP client) and call the tool again.`;

/** A call's lane, or why it has none: its session went, the call was cancelled, or there are too many sessions. */
export type LaneResult = { readonly ok: true; readonly lane: Lane } | { readonly ok: false; readonly reason: 'gone' | 'cancelled' | 'full' };

/** The terminal session a connection's process says it belongs to, and what it proved it with. */
interface TerminalClaim extends TerminalProofClaim {
  readonly nonce: string;
  readonly verified: boolean;
}

/** One hub session, i.e. one connection of one MCP process. */
interface Conn {
  readonly key?: string;
  readonly proof: Proof;
  readonly lane?: LaneId;
  readonly terminal?: TerminalClaim;
}

/** One MCP lane: the key it was proven with (if any) and the session it is reachable on now. */
interface Binding {
  readonly key?: string;
  readonly session?: string;
  readonly grace?: TimerHandle;
}

export class McpLanes {
  private conns: ReadonlyMap<string, Conn> = new Map();
  private bindings: ReadonlyMap<LaneId, Binding> = new Map();
  /** Sessions the hub dropped or ended, or that a proven return replaced: they never speak again. */
  private retired: readonly string[] = [];
  private readonly waiters = new Map<string, Set<() => void>>();
  private readonly proofTimers = new Map<string, TimerHandle>();
  private readonly book: ChallengeBook;
  private readonly timers: Timers;
  private readonly verify: Verify;

  constructor(private readonly deps: McpLanesDeps) {
    this.timers = deps.timers ?? realTimers;
    this.verify = deps.verify ?? verifySessionAnswer;
    this.book = new ChallengeBook(() => this.timers.now(), this.ttl);
  }

  private get ttl(): number {
    return this.deps.challengeTtlMs ?? CHALLENGE_TTL_MS;
  }

  /** The lane a session works in now, if it has one. */
  laneOf(session: string): LaneId | undefined {
    const lane = this.conns.get(session)?.lane;
    return lane && this.isLive(lane) ? lane : undefined;
  }

  /** A session's process registered its key: challenge it. Only the first word of a new session counts. */
  register(session: string, key: string): void {
    if (!validSessionId(session) || !validSessionKey(key) || this.conns.has(session) || this.retired.includes(session)) return;
    this.setConn(session, { key, proof: 'pending' });
    this.proofTimers.set(session, this.timers.set(() => this.settle(session, 'failed'), this.ttl));
    this.deps.challenge(session, this.book.issue(session));
  }

  /**
   * The session's answer. True when it proved its key; a proven return takes its old lane back.
   * A terminal claim in the answer counts only with the same one-time challenge answered right.
   */
  async answer(session: string, nonce: string, signature: string, terminal?: TerminalProofClaim): Promise<boolean> {
    const conn = this.conns.get(session);
    if (!conn?.key || conn.proof !== 'pending' || !this.book.take(session, nonce)) return false;
    const ok = await this.verify(conn.key, nonce, session, signature).catch(() => false);
    if (this.conns.get(session) !== conn) return false;
    // Before the session settles, so a call that waited for the proof finds the claim already there.
    let claim: TerminalClaim | undefined;
    if (ok && terminal && validTerminalId(terminal.id) && validTerminalProof(terminal.proof)) {
      claim = { ...terminal, nonce, verified: await this.checkTerminal(terminal.id, nonce, session, terminal.proof) };
      if (this.conns.get(session) !== conn) return false;
    }
    if (claim) this.setConn(session, { ...conn, terminal: claim });
    this.settle(session, ok ? 'proven' : 'failed');
    if (ok) this.reattach(session, conn.key);
    return ok;
  }

  /**
   * The terminal session this connection's process proved it belongs to, if any. A proof the
   * panel could not check yet (it had not learned the session's secret) is checked again here.
   * Never the id a call merely names.
   */
  async provenTerminal(session: string): Promise<string | undefined> {
    const claim = this.conns.get(session)?.terminal;
    if (!claim) return undefined;
    if (claim.verified) return claim.id;
    if (!(await this.checkTerminal(claim.id, claim.nonce, session, claim.proof))) return undefined;
    const conn = this.conns.get(session);
    if (conn?.terminal === claim) this.setConn(session, { ...conn, terminal: { ...claim, verified: true } });
    return claim.id;
  }

  /** The terminal session ended: no connection speaks for it any more. */
  releaseTerminal(terminalId: string): void {
    const holders = [...this.conns].filter(([, c]) => c.terminal?.id === terminalId);
    if (holders.length === 0) return;
    const next = new Map(this.conns);
    for (const [session, conn] of holders) next.set(session, { ...conn, terminal: undefined });
    this.conns = next;
  }

  private async checkTerminal(terminalId: string, nonce: string, session: string, proof: string): Promise<boolean> {
    return (await this.deps.verifyTerminal?.(terminalId, nonce, session, proof).catch(() => false)) === true;
  }

  /**
   * The session's lane for a call, made on its first call. A session whose proof is under way
   * waits for it, at most PROOF_WAIT_MS and only while the call is not cancelled; a proof not in by
   * then counts as failed, so the call gets a new lane, never the old one.
   */
  async laneFor(session: string, client: string | undefined, signal?: AbortSignal): Promise<LaneResult> {
    if (this.retired.includes(session)) return { ok: false, reason: 'gone' };
    if (!this.conns.has(session)) this.setConn(session, { proof: 'none' });
    if ((await this.awaitProof(session, signal)) === 'cancelled') return { ok: false, reason: 'cancelled' };
    const conn = this.conns.get(session);
    if (!conn) return { ok: false, reason: 'gone' };
    const current = conn.lane ? this.deps.store.get(conn.lane) : undefined;
    if (current && !current.done) return { ok: true, lane: current };
    if (this.liveMcpLanes() >= MAX_MCP_LANES) return { ok: false, reason: 'full' };
    return { ok: true, lane: this.open(session, conn, client) };
  }

  /**
   * The lane the session already has, once its proof (if under way) has settled, as for laneFor;
   * never a new one. For calls that only read or stop what a lane already owns (a delegated run's
   * result or stop): a session that has no lane has nothing of its own to read.
   */
  async existingLane(session: string, signal?: AbortSignal): Promise<Lane | undefined> {
    if (this.retired.includes(session) || !this.conns.has(session)) return undefined;
    if ((await this.awaitProof(session, signal)) === 'cancelled') return undefined;
    const lane = this.conns.get(session)?.lane;
    const found = lane ? this.deps.store.get(lane) : undefined;
    return found && !found.done ? found : undefined;
  }

  /** The session's connection dropped: its lane waits for a proven return until the grace time ends. */
  drop(session: string): void {
    const lane = this.forgetConn(session);
    const binding = lane ? this.bindings.get(lane) : undefined;
    if (!lane || !binding || binding.session !== session) return;
    // No proven key: nothing can ever take it back, so keeping it would only hold its tabs.
    if (binding.key === undefined) return this.endLane(lane);
    const grace = this.timers.set(() => this.expire(lane), this.deps.graceMs ?? BRIDGE_GRACE_MS);
    this.setBinding(lane, { key: binding.key, grace });
    this.deps.lifecycle?.bridgeDropped(lane);
    this.deps.onChange?.();
  }

  /** The session ended for good (bye, or an older hub): its lane ends now. */
  end(session: string): void {
    const lane = this.forgetConn(session);
    if (lane && this.bindings.get(lane)?.session === session) this.endLane(lane);
  }

  /** The panel lost the hub: every session it had dropped. The next hub names sessions afresh (the same hub may reuse its ids). */
  disconnect(): void {
    for (const session of [...this.conns.keys()]) this.drop(session);
    this.book.clear();
    this.retired = [];
  }

  /** The link itself is gone (turned off, other port or token): every lane ends now. */
  endAll(): void {
    for (const session of [...this.conns.keys()]) this.forgetConn(session);
    for (const lane of [...this.bindings.keys()]) this.endLane(lane);
    this.book.clear();
    this.retired = [];
  }

  private liveMcpLanes(): number {
    return this.deps.store.list({ live: true }).filter((l) => l.kind === 'mcp').length;
  }

  /** Waits while the session's proof is under way: until it settles, the call is cancelled, or PROOF_WAIT_MS. */
  private async awaitProof(session: string, signal?: AbortSignal): Promise<'settled' | 'cancelled'> {
    if (signal?.aborted) return 'cancelled';
    if (this.conns.get(session)?.proof !== 'pending') return 'settled';
    let timer: TimerHandle | undefined;
    let onAbort: (() => void) | undefined;
    const outcome = await new Promise<'settled' | 'late' | 'cancelled'>((resolve) => {
      timer = this.timers.set(() => resolve('late'), PROOF_WAIT_MS);
      onAbort = () => resolve('cancelled');
      signal?.addEventListener('abort', onAbort, { once: true });
      void this.settled(session).then(() => resolve('settled'));
    });
    if (timer !== undefined) this.timers.clear(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    if (outcome === 'late') this.settle(session, 'failed');
    return outcome === 'cancelled' ? 'cancelled' : 'settled';
  }

  private open(session: string, conn: Conn, client: string | undefined): Lane {
    const lane = this.deps.store.open({ kind: 'mcp', session, client: clientLabel(client) });
    const key = conn.proof === 'proven' ? conn.key : undefined;
    this.setConn(session, { ...conn, lane: lane.id });
    this.setBinding(lane.id, { key, session });
    this.deps.onChange?.();
    return lane;
  }

  /** A proven key that some live lane was proven with: that lane is this session's now. */
  private reattach(session: string, key: string): void {
    const found = [...this.bindings].find(([lane, b]) => b.key === key && this.isLive(lane));
    if (!found) return;
    const [lane, binding] = found;
    if (binding.grace !== undefined) this.timers.clear(binding.grace);
    // The same process on an older connection the hub has not dropped yet: that one no longer speaks for the lane.
    if (binding.session && binding.session !== session) {
      this.forgetConn(binding.session);
      this.deps.onSuperseded?.(binding.session);
    }
    this.setBinding(lane, { key, session });
    this.setConn(session, { ...this.conns.get(session)!, lane });
    this.deps.lifecycle?.bridgeReturned(lane);
    this.deps.onReturned?.(lane);
    this.deps.onChange?.();
  }

  private expire(lane: LaneId): void {
    const binding = this.bindings.get(lane);
    if (binding && binding.session === undefined) this.endLane(lane);
  }

  private endLane(lane: LaneId): void {
    const binding = this.bindings.get(lane);
    if (binding?.grace !== undefined) this.timers.clear(binding.grace);
    const next = new Map(this.bindings);
    next.delete(lane);
    this.bindings = next;
    const ended = this.deps.store.end(lane);
    this.deps.lifecycle?.endSession(lane);
    this.deps.onEnded?.(lane, ended?.releasedTabs ?? []);
    this.deps.onChange?.();
  }

  private isLive(lane: LaneId): boolean {
    const l = this.deps.store.get(lane);
    return !!l && !l.done;
  }

  /** Removes the session; returns the lane it had. A call waiting on its proof goes on, without one. */
  private forgetConn(session: string): LaneId | undefined {
    const conn = this.conns.get(session);
    if (!conn) return undefined;
    const next = new Map(this.conns);
    next.delete(session);
    this.conns = next;
    this.retired = [...this.retired, session].slice(-RETIRED_KEPT);
    this.book.forget(session);
    this.release(session);
    return conn.lane;
  }

  private settle(session: string, proof: 'proven' | 'failed'): void {
    const conn = this.conns.get(session);
    if (conn?.proof === 'pending') this.setConn(session, { ...conn, proof });
    if (proof === 'failed') this.book.forget(session);
    this.release(session);
  }

  private release(session: string): void {
    const timer = this.proofTimers.get(session);
    if (timer !== undefined) this.timers.clear(timer);
    this.proofTimers.delete(session);
    const waiting = this.waiters.get(session);
    this.waiters.delete(session);
    for (const w of waiting ?? []) w();
  }

  private settled(session: string): Promise<void> {
    return new Promise((resolve) => {
      const set = this.waiters.get(session) ?? new Set<() => void>();
      this.waiters.set(session, set.add(resolve));
    });
  }

  private setConn(session: string, conn: Conn): void {
    this.conns = new Map(this.conns).set(session, conn);
  }

  private setBinding(lane: LaneId, binding: Binding): void {
    this.bindings = new Map(this.bindings).set(lane, binding);
  }
}
