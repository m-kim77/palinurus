/**
 * MCP sessions and their lanes (workspaces §3.1, §3.4). The hub names each connection with a
 * session id that changes whenever the connection does; the lane is what lasts. A session whose
 * process registered a key and proved it holds the private half can get its old lane back after
 * its connection dropped, within the grace time. Anything else (no key, a failed or late proof, a
 * new process) gets a new lane. An explicit end cleans up at once; a drop waits for the grace time,
 * but only for a lane a proven key can take back: any other lane ends at once.
 *
 * Calls are proven one by one too (see proveCall): a hub session's lane is reachable only by a call
 * signed under that session's key. Any other call on a session that registered a key (unsigned, bad
 * or replayed signature, old stamp, an old relay that does not sign) goes to a second lane of that
 * session, the unproven one: new, no tabs, no grants, and never the proven lane.
 *
 * Live MCP lanes are capped (MAX_MCP_LANES): past the cap a new session's first call is refused.
 *
 * Nothing here touches Chrome; the panel wires it to the bridge link and the tab scope.
 */
import { clientLabel, validSessionId, validSessionKey, verifyLaneCall, verifySessionAnswer } from '../../../mcp-bridge/src/protocol';
import { realTimers, type TimerHandle, type Timers } from '../delegate/clock';
import { BRIDGE_GRACE_MS } from '../delegate/limits';
import type { Lane, LaneId, LaneStore, TabId } from '../lane';
import { parseArgsText, StampBook } from './call-stamps';
import { CHALLENGE_TTL_MS, ChallengeBook } from './challenges';
import type { BridgeCall } from './link';

/** What a delegate run manager needs to hear (DelegateManager has these). Keyed by lane id. */
export interface SessionLifecycle {
  bridgeDropped(owner: string): void;
  bridgeReturned(owner: string): void;
  endSession(owner: string): void;
}

export type Verify = (key: string, nonce: string, session: string, signature: string) => Promise<boolean>;
export type VerifyCall = (key: string, session: string, stamp: string, name: string, argsText: string, signature: string) => Promise<boolean>;

/** Which of a session's lanes a call is for: the proven one only for a call that proved itself (BridgeCall.laneProven). */
export interface LaneScope {
  readonly unproven?: boolean;
}

/** The scope of a call, after proveCall. Anything not proven is unproven. */
export const scopeOf = (call: Pick<BridgeCall, 'laneProven'>): LaneScope => ({ unproven: !call.laneProven });

export interface McpLanesDeps {
  store: LaneStore;
  /** Sends a challenge to the session's process (through the hub). */
  challenge: (session: string, nonce: string) => void;
  verify?: Verify;
  verifyCall?: VerifyCall;
  timers?: Timers;
  graceMs?: number;
  challengeTtlMs?: number;
  /** The stamp book calls are spent in; the panel shares it with the terminal proofs (callStamps). */
  stamps?: StampBook;
  /**
   * The panel announced SESSION_PROOF_CAP, so every session that has no key is one whose hub did not
   * forward its `register` (an old relay or hub, or a hostile hub): its calls are all unproven. Without
   * it a keyless session keeps one lane, as before the cap existed.
   */
  requireKeys?: boolean;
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

/** One hub session, i.e. one connection of one MCP process. */
interface Conn {
  readonly key?: string;
  readonly proof: Proof;
  readonly lane?: LaneId;
  /** Where this session's calls go when they are not proven to be its own (only for a session with a key). */
  readonly unprovenLane?: LaneId;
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
  private readonly verifyCall: VerifyCall;
  /** Stamps of calls proven as a lane's own: a signature is good for one call. */
  private readonly stamps: StampBook;

  constructor(private readonly deps: McpLanesDeps) {
    this.stamps = deps.stamps ?? new StampBook();
    this.timers = deps.timers ?? realTimers;
    this.verify = deps.verify ?? verifySessionAnswer;
    this.verifyCall = deps.verifyCall ?? verifyLaneCall;
    this.book = new ChallengeBook(() => this.timers.now(), this.ttl);
  }

  private get ttl(): number {
    return this.deps.challengeTtlMs ?? CHALLENGE_TTL_MS;
  }

  /** The lane a session works in now, if it has one. */
  /** The hub sessions that work in `lane` now (more than one while a replaced connection lingers). */
  sessionsOf(lane: LaneId): string[] {
    return [...this.conns].filter(([, c]) => c.lane === lane).map(([session]) => session);
  }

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

  /** The session's answer. True when it proved its key; a proven return takes its old lane back. */
  async answer(session: string, nonce: string, signature: string): Promise<boolean> {
    const conn = this.conns.get(session);
    if (!conn?.key || conn.proof !== 'pending' || !this.book.take(session, nonce)) return false;
    const ok = await this.verify(conn.key, nonce, session, signature).catch(() => false);
    if (this.conns.get(session) !== conn) return false;
    this.settle(session, ok ? 'proven' : 'failed');
    if (ok) this.reattach(session, conn.key);
    return ok;
  }

  /**
   * Checks a call's lane signature. It is the session's own call (`laneProven`, with `args` taken from
   * the signed text) only when the session registered a key and the signature verifies under it over
   * this session, stamp, tool and argument text, and the stamp is recent and unused. The stamp is spent
   * only once the signature checked, so a forged call cannot burn a real one. Anything else comes back
   * without `laneProven`: the hub's `args` stay as they are, and the call is for the unproven lane.
   */
  async proveCall(call: BridgeCall, now: number = this.timers.now()): Promise<BridgeCall> {
    const claim = call.callProof;
    const key = this.conns.get(call.session)?.key;
    if (!claim?.laneProof || key === undefined || !this.stamps.isFresh(claim.stamp, now)) return call;
    const ok = await this.verifyCall(key, call.session, claim.stamp, call.name, claim.argsText, claim.laneProof).catch(() => false);
    const args = ok ? parseArgsText(claim.argsText) : undefined;
    // The session may have gone, or been replaced, while the signature was checked; a copy of this call may have been proven meanwhile.
    if (!args || this.conns.get(call.session)?.key !== key || !this.stamps.spend(claim.stamp, now)) return call;
    return { ...call, args, laneProven: true };
  }

  /**
   * The session's lane for a call, made on its first call. A session whose proof is under way
   * waits for it, at most PROOF_WAIT_MS and only while the call is not cancelled; a proof not in by
   * then counts as failed, so the call gets a new lane, never the old one.
   */
  async laneFor(session: string, client: string | undefined, signal?: AbortSignal, scope: LaneScope = {}): Promise<LaneResult> {
    if (this.retired.includes(session)) return { ok: false, reason: 'gone' };
    if (!this.conns.has(session)) this.setConn(session, { proof: 'none' });
    // The unproven lane does not depend on the session's proof, so its calls do not wait for it.
    const shadow = this.unprovenScope(session, scope);
    if (!shadow && (await this.awaitProof(session, signal)) === 'cancelled') return { ok: false, reason: 'cancelled' };
    const conn = this.conns.get(session);
    if (!conn) return { ok: false, reason: 'gone' };
    const slot = shadow ? conn.unprovenLane : conn.lane;
    const current = slot ? this.deps.store.get(slot) : undefined;
    if (current && !current.done) return { ok: true, lane: current };
    if (this.liveMcpLanes() >= MAX_MCP_LANES) return { ok: false, reason: 'full' };
    return { ok: true, lane: this.open(session, conn, client, shadow) };
  }

  /**
   * The lane the session already has, once its proof (if under way) has settled, as for laneFor;
   * never a new one. For calls that only read or stop what a lane already owns (a delegated run's
   * result or stop): a session that has no lane has nothing of its own to read.
   */
  async existingLane(session: string, signal?: AbortSignal, scope: LaneScope = {}): Promise<Lane | undefined> {
    if (this.retired.includes(session) || !this.conns.has(session)) return undefined;
    const shadow = this.unprovenScope(session, scope);
    if (!shadow && (await this.awaitProof(session, signal)) === 'cancelled') return undefined;
    const conn = this.conns.get(session);
    const lane = shadow ? conn?.unprovenLane : conn?.lane;
    const found = lane ? this.deps.store.get(lane) : undefined;
    return found && !found.done ? found : undefined;
  }

  /** The session's connection dropped: its lane waits for a proven return until the grace time ends. */
  drop(session: string): void {
    const gone = this.forgetConn(session);
    this.endUnproven(gone, session);
    const lane = gone?.lane;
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
    const gone = this.forgetConn(session);
    this.endUnproven(gone, session);
    const lane = gone?.lane;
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

  /**
   * A session with a key has a second, unproven lane for the calls that are not proven its own. Without a
   * key it has just one, unless the panel announced session proofs (`requireKeys`): then a keyless session
   * is one whose key was suppressed or never sent, and all its calls are unproven.
   */
  private unprovenScope(session: string, scope: LaneScope): boolean {
    return !!scope.unproven && (this.requiresKeys || this.conns.get(session)?.key !== undefined);
  }

  get requiresKeys(): boolean {
    return !!this.deps.requireKeys;
  }

  /** Whether the session registered a key (proven or not yet). */
  hasKey(session: string): boolean {
    return this.conns.get(session)?.key !== undefined;
  }

  /** An ended session's unproven lane goes with it at once: nothing can ever take it back. */
  private endUnproven(gone: Conn | undefined, session: string): void {
    const lane = gone?.unprovenLane;
    if (lane && this.bindings.get(lane)?.session === session) this.endLane(lane);
  }

  private open(session: string, conn: Conn, client: string | undefined, unproven = false): Lane {
    const lane = this.deps.store.open({ kind: 'mcp', session, client: clientLabel(client) });
    if (unproven) {
      // No grants by design (§3.4): saved info stays locked for it, whatever the user chose for other lanes.
      this.deps.store.markUnproven(lane.id);
      this.setConn(session, { ...conn, unprovenLane: lane.id });
      this.setBinding(lane.id, { session });
      this.deps.onChange?.();
      return lane;
    }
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
      this.endUnproven(this.forgetConn(binding.session), binding.session);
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

  /** Removes the session; returns what it had. A call waiting on its proof goes on, without one. */
  private forgetConn(session: string): Conn | undefined {
    const conn = this.conns.get(session);
    if (!conn) return undefined;
    const next = new Map(this.conns);
    next.delete(session);
    this.conns = next;
    this.retired = [...this.retired, session].slice(-RETIRED_KEPT);
    this.book.forget(session);
    this.release(session);
    return conn;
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
