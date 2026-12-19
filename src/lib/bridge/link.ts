/**
 * The side panel's end of the MCP bridge: connects to the bridge hub on 127.0.0.1:<port>, proves
 * it has the pairing token and checks that the hub has it too, then runs the hub's tool calls: each
 * session's one after another, different sessions side by side (workspaces §5.1). The panel does
 * this, not the service worker, which Chrome stops when idle.
 */
import { KeyedQueue } from './session-queues';
import type { StaleHub } from './stale-hub';
import { CLOSE, hubInfoOf, hubIsStale, makeProof, PROTOCOL_VERSION, randomHex, sameProof, SESSION_PROOF_CAP, validNonce, validTerminalId, type CallResult, type WireTool } from '../../../mcp-bridge/src/protocol';

export type LinkStatus =
  | { state: 'off' }
  /** No bridge on the port yet (no MCP client running), or reconnecting. */
  | { state: 'waiting' }
  /** `staleHub`: the hub's `hello` shows an older bridge (no lane proof, or an older build); its pid when it said one. */
  | { state: 'connected'; staleHub?: StaleHub }
  /** auth: the bridge has another token · hub-auth: the program on the port could not prove the token · busy: another panel is connected · version: different protocol. */
  | { state: 'refused'; reason: 'auth' | 'hub-auth' | 'busy' | 'version' };

/**
 * What a call carries to prove who made it; not yet checked. The stamp and the exact argument text
 * are shared by both proofs: `proof` is the terminal session's MAC (see makeCallProof), `laneProof`
 * the signature of the MCP process under its session key (see proveLaneCall). Either may be missing.
 */
export interface CallProofClaim {
  readonly stamp: string;
  readonly argsText: string;
  readonly proof?: string;
  readonly laneProof?: string;
}

export interface BridgeCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** The MCP client's name, e.g. "claude-code", "codex-mcp-client". */
  client?: string;
  /** Which client process: each keeps its own current tab and last snapshot. */
  session: string;
  /** The terminal session id the call names. Only a claim: `provenSessionId` says whether it holds. */
  sessionId?: string;
  /** The call proof as received; `proveCall` checks it. */
  callProof?: CallProofClaim;
  /**
   * Set when the call's signature checked under the key its hub session registered: the call is that
   * session's own and `args` are the signed ones. Without it the call is an unproven lane's, whatever session the hub named.
   */
  laneProven?: boolean;
  /** Set by `proveCall` when the proof checked: the call is for this terminal session and `args` are the proven ones. */
  provenSessionId?: string;
  /** Set by `proveCall` when the call must not run, and why (the text is its error result). */
  refused?: string;
}

export interface LinkOptions {
  port: number;
  token: string;
  onStatus: (s: LinkStatus) => void;
  run: (call: BridgeCall, signal: AbortSignal) => Promise<CallResult>;
  /**
   * Checks a call's proofs, if it has any, before anything else: returns the call with `args` taken
   * from the proven text and `provenSessionId` / `laneProven` set for what checked, or without them
   * when it does not. Without it no call is ever proven. Calls are checked one at a time, in arrival order.
   */
  proveCall?: (call: BridgeCall) => Promise<BridgeCall>;
  /**
   * Runs at the start of a call's turn in its session's queue (e.g. waiting for the session's proof),
   * so a call held up there holds up only its own session's calls, not every session's.
   */
  admit?: (call: BridgeCall, signal: AbortSignal) => Promise<void>;
  /**
   * Calls that never act on a tab or its page (a delegated run's result and stop, the tab list): once admitted they run at
   * once, beside their session's queue, so a long wait never holds up the browser actions and a stop never
   * waits behind one.
   */
  direct?: (call: BridgeCall) => boolean;
  /** The client of this session ended (it said so, or an older hub saw it leave). */
  onSessionEnd?: (session: string) => void;
  /** The connection of this session dropped; its process may come back on a new session (§3.4). */
  onSessionDrop?: (session: string) => void;
  /** The process of this session registered its public key. */
  onRegister?: (session: string, key: string) => void;
  /** The session's answer to the panel's challenge. Never logged or shown. */
  onAnswer?: (session: string, nonce: string, signature: string) => void;
  /** The connection to the bridge closed: every client's session is unreachable until it reconnects. */
  onDisconnect?: () => void;
}

/** The calls of one hub session that may be waiting or running at once; the next one is answered with an error at once. */
export const MAX_QUEUED_CALLS_PER_SESSION = 32;

const RETRY_MS: Record<string, number> = { waiting: 2000, auth: 10000, 'hub-auth': 10000, busy: 5000, version: 15000 };

export class BridgeLink {
  private ws: WebSocket | null = null;
  private stopped = true;
  private timer?: ReturnType<typeof setTimeout>;
  private tools: WireTool[] = [];
  /** A queue per hub session: its calls run in the order they arrived, and a stuck one holds up no other session. */
  private queues = new KeyedQueue();
  /** Calls are proven one after another, so checking one never lets a later one pass it. */
  private intake: Promise<void> = Promise.resolve();
  private terminalCalls = new Map<string, string>();
  private running = new Map<string, AbortController>();
  /** The hub session of each running or queued call. */
  private callSessions = new Map<string, string>();
  /** Sockets whose hub proved the token: the only ones whose calls are run. */
  private readyFlags = new WeakSet<WebSocket>();
  /** Set while connected to a hub whose `hello` shows it is out of date. */
  private stale: StaleHub | null = null;
  /** What the hub's `hello` showed, kept until it proves the token (`ready`). */
  private pendingStale: StaleHub | null = null;
  private opts: LinkOptions;

  constructor(opts: LinkOptions) {
    this.opts = opts;
  }

  /** The connected hub is an outdated bridge: calls through it come without lane proofs. */
  get staleHub(): StaleHub | null {
    return this.stale;
  }

  start() {
    this.stopped = false;
    this.connect();
  }

  /** Unload may destroy the JS context before a rejected card promise reaches the socket. */
  closeCards(waiting: WeakSet<AbortSignal>, text: string) {
    for (const [id, ctrl] of this.running) {
      if (!waiting.has(ctrl.signal) || !this.ready(this.ws)) continue;
      this.ws!.send(JSON.stringify({ type: 'result', id, error: true, text }));
      this.running.delete(id);
    }
  }

  /**
   * Stops every running and queued call of a hub session: its connection no longer speaks for its
   * lane (the same process proved itself on a newer one), so nothing it asked for may still happen.
   */
  cancelSession(session: string) {
    for (const [id, s] of this.callSessions) if (s === session) this.running.get(id)?.abort();
  }

  cancelTerminal(sessionId: string) {
    for (const [id, session] of this.terminalCalls) if (session === sessionId) this.running.get(id)?.abort();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.ws?.close();
    this.ws = null;
    this.abortAll();
    this.opts.onStatus({ state: 'off' });
  }

  /** Sends a one-time challenge to a session's process (through the hub). */
  challenge(session: string, nonce: string) {
    if (this.ready(this.ws)) this.ws!.send(JSON.stringify({ type: 'challenge', session, nonce }));
  }

  /** The tools to offer; sent now if connected, else on connecting. */
  setTools(tools: WireTool[]) {
    this.tools = tools;
    if (this.ready(this.ws)) this.ws!.send(JSON.stringify({ type: 'tools', tools }));
  }

  private ready(ws: WebSocket | null) {
    return !!ws && ws.readyState === WebSocket.OPEN && this.readyFlags.has(ws);
  }

  private connect() {
    if (this.stopped) return;
    const { port, token } = this.opts;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
    this.ws = ws;
    let expected = '';
    let refused: Extract<LinkStatus, { state: 'refused' }>['reason'] | null = null;
    const refuse = (reason: NonNullable<typeof refused>, code: number) => {
      refused = reason;
      ws.close(code);
    };
    ws.onmessage = async (ev) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return ws.close(CLOSE.protocol);
      }
      if (!this.readyFlags.has(ws)) {
        if (msg.type === 'hello' && !expected) {
          if (msg.v !== PROTOCOL_VERSION) return refuse('version', CLOSE.version);
          if (!validNonce(msg.nonce)) return ws.close(CLOSE.protocol);
          const hub = hubInfoOf(msg);
          this.pendingStale = hubIsStale(hub) ? { pid: hub.pid } : null;
          const mine = randomHex();
          expected = await makeProof(token, 'hub', msg.nonce, mine);
          // caps: an older hub ignores it; a newer one then registers sessions and reports drops (§3.4).
          ws.send(JSON.stringify({ type: 'auth', role: 'panel', nonce: mine, proof: await makeProof(token, 'panel', msg.nonce, mine), caps: [SESSION_PROOF_CAP] }));
        } else if (msg.type === 'ready' && expected) {
          // Nothing is run for a program that cannot prove it has the token.
          if (!sameProof(msg.proof, expected)) return refuse('hub-auth', CLOSE.auth);
          this.readyFlags.add(ws);
          this.stale = this.pendingStale;
          this.opts.onStatus(this.stale ? { state: 'connected', staleHub: this.stale } : { state: 'connected' });
          ws.send(JSON.stringify({ type: 'tools', tools: this.tools }));
        } else ws.close(CLOSE.protocol);
        return;
      }
      if (msg.type === 'call' && typeof msg.id === 'string' && typeof msg.name === 'string') {
        const args = msg.args && typeof msg.args === 'object' && !Array.isArray(msg.args) ? (msg.args as Record<string, unknown>) : {};
        this.receive(ws, { id: msg.id, name: msg.name, args, sessionId: typeof msg.session_id === 'string' ? msg.session_id : undefined, callProof: callProofOf(msg), client: typeof msg.client === 'string' ? msg.client : undefined, session: typeof msg.session === 'string' ? msg.session : '' });
      } else if (msg.type === 'cancel' && typeof msg.id === 'string') {
        this.running.get(msg.id)?.abort();
      } else if (typeof msg.session === 'string') this.sessionMessage(msg.session, msg);
    };
    ws.onclose = (ev) => {
      if (this.ws === ws) {
        this.ws = null;
        this.stale = null;
      }
      this.abortAll();
      if (this.readyFlags.has(ws)) this.opts.onDisconnect?.();
      if (this.stopped) return;
      const reason = refused ?? (ev.code === CLOSE.auth ? 'auth' : ev.code === CLOSE.busy ? 'busy' : ev.code === CLOSE.version ? 'version' : null);
      this.opts.onStatus(reason ? { state: 'refused', reason } : { state: 'waiting' });
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.connect(), RETRY_MS[reason ?? 'waiting']);
    };
  }

  private sessionMessage(session: string, msg: Record<string, unknown>) {
    if (msg.type === 'session-end') this.opts.onSessionEnd?.(session);
    else if (msg.type === 'session-drop') this.opts.onSessionDrop?.(session);
    else if (msg.type === 'register' && typeof msg.key === 'string') this.opts.onRegister?.(session, msg.key);
    else if (msg.type === 'answer' && typeof msg.nonce === 'string' && typeof msg.signature === 'string') {
      this.opts.onAnswer?.(session, msg.nonce, msg.signature);
    }
  }

  private queuedOf(session: string): number {
    let n = 0;
    for (const s of this.callSessions.values()) if (s === session) n++;
    return n;
  }

  /**
   * Registers the call (so a cancel finds it at once), then proves it, if it carries a proof, and
   * queues it. Without a proof, or when it fails, the call goes on as one that claims nothing.
   */
  private receive(ws: WebSocket, call: BridgeCall) {
    if (this.queuedOf(call.session) >= MAX_QUEUED_CALLS_PER_SESSION) {
      if (this.ready(ws)) ws.send(JSON.stringify({ type: 'result', id: call.id, error: true, text: `Too many calls are waiting in this session (${MAX_QUEUED_CALLS_PER_SESSION}). Wait for the earlier ones to finish, then call again.` }));
      return;
    }
    const ctrl = new AbortController();
    this.running.set(call.id, ctrl);
    this.callSessions.set(call.id, call.session);
    if (call.sessionId) this.terminalCalls.set(call.id, call.sessionId);
    const prove = this.opts.proveCall;
    if (!prove) return this.enqueue(ws, { ...call, callProof: undefined }, ctrl);
    // Every call takes its turn here, proven or not, so a call that needs checking is never overtaken.
    this.intake = this.intake
      .then(() => (call.callProof ? prove(call) : call))
      .catch(() => ({ ...call, callProof: undefined }) as BridgeCall)
      .then((checked) => this.enqueue(ws, checked, ctrl));
  }

  /**
   * A session's calls cannot overlap (they act on the same tabs): each goes into its session's queue,
   * in the order the proofs were checked, and is admitted and run when its turn comes. Direct ones
   * are admitted and run at once. Sessions do not wait for each other here; calls that reach the
   * same workspace are held back where they run (the workspace's lock).
   */
  private enqueue(ws: WebSocket, call: BridgeCall, ctrl: AbortController) {
    const turn = async () => {
      if (!call.refused) await this.opts.admit?.(call, ctrl.signal).catch(() => undefined);
      await this.answer(ws, call, ctrl);
    };
    if (this.opts.direct?.(call)) return void turn();
    void this.queues.add(call.session, turn);
  }

  private async answer(ws: WebSocket, call: BridgeCall, ctrl: AbortController) {
    let r: CallResult;
    if (ctrl.signal.aborted) r = { text: 'Cancelled.', error: true };
    else if (call.refused) r = { text: call.refused, error: true };
    else {
      try {
        r = await this.opts.run(call, ctrl.signal);
      } catch (e) {
        r = { text: `Error: ${(e as Error).message}`, error: true };
      }
    }
    this.terminalCalls.delete(call.id);
    this.callSessions.delete(call.id);
    if (!this.running.delete(call.id)) return;
    if (this.ready(ws)) ws.send(JSON.stringify({ type: 'result', id: call.id, ...r }));
  }

  private abortAll() {
    for (const c of this.running.values()) c.abort();
  }
}

/** The call proof fields of a `call` message, or none: the stamp and argument text, and at least one proof over them. */
function callProofOf(msg: Record<string, unknown>): CallProofClaim | undefined {
  const { tcall, targs, tproof, lproof } = msg;
  if (typeof tcall !== 'string' || typeof targs !== 'string') return undefined;
  const proof = typeof tproof === 'string' && validTerminalId(msg.session_id) ? tproof : undefined;
  const laneProof = typeof lproof === 'string' ? lproof : undefined;
  return proof || laneProof ? { stamp: tcall, argsText: targs, proof, laneProof } : undefined;
}
