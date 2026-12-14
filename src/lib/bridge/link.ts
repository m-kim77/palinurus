/**
 * The side panel's end of the MCP bridge: connects to the bridge hub on 127.0.0.1:<port>, proves
 * it has the pairing token and checks that the hub has it too, then runs the hub's tool calls one
 * at a time. The panel does this, not the service worker, which Chrome stops when idle.
 */
import { CLOSE, makeProof, PROTOCOL_VERSION, randomHex, sameProof, validNonce, type CallResult, type WireTool } from '../../../mcp-bridge/src/protocol';

export type LinkStatus =
  | { state: 'off' }
  /** No bridge on the port yet (no MCP client running), or reconnecting. */
  | { state: 'waiting' }
  | { state: 'connected' }
  /** auth: the bridge has another token · hub-auth: the program on the port could not prove the token · busy: another panel is connected · version: different protocol. */
  | { state: 'refused'; reason: 'auth' | 'hub-auth' | 'busy' | 'version' };

export interface BridgeCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** The MCP client's name, e.g. "claude-code", "codex-mcp-client". */
  client?: string;
  /** Which client process: each keeps its own current tab and last snapshot. */
  session: string;
  sessionId?: string;
}

export interface LinkOptions {
  port: number;
  token: string;
  onStatus: (s: LinkStatus) => void;
  run: (call: BridgeCall, signal: AbortSignal) => Promise<CallResult>;
  /** The client of this session disconnected from the bridge. */
  onSessionEnd?: (session: string) => void;
  /** The connection to the bridge closed: every client's session is unreachable until it reconnects. */
  onDisconnect?: () => void;
}

const RETRY_MS: Record<string, number> = { waiting: 2000, auth: 10000, 'hub-auth': 10000, busy: 5000, version: 15000 };

export class BridgeLink {
  private ws: WebSocket | null = null;
  private stopped = true;
  private timer?: ReturnType<typeof setTimeout>;
  private tools: WireTool[] = [];
  private queue: Promise<void> = Promise.resolve();
  private terminalCalls = new Map<string, string>();
  private running = new Map<string, AbortController>();
  /** Sockets whose hub proved the token: the only ones whose calls are run. */
  private readyFlags = new WeakSet<WebSocket>();
  private opts: LinkOptions;

  constructor(opts: LinkOptions) {
    this.opts = opts;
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
          const mine = randomHex();
          expected = await makeProof(token, 'hub', msg.nonce, mine);
          ws.send(JSON.stringify({ type: 'auth', role: 'panel', nonce: mine, proof: await makeProof(token, 'panel', msg.nonce, mine) }));
        } else if (msg.type === 'ready' && expected) {
          // Nothing is run for a program that cannot prove it has the token.
          if (!sameProof(msg.proof, expected)) return refuse('hub-auth', CLOSE.auth);
          this.readyFlags.add(ws);
          this.opts.onStatus({ state: 'connected' });
          ws.send(JSON.stringify({ type: 'tools', tools: this.tools }));
        } else ws.close(CLOSE.protocol);
        return;
      }
      if (msg.type === 'call' && typeof msg.id === 'string' && typeof msg.name === 'string') {
        const args = msg.args && typeof msg.args === 'object' && !Array.isArray(msg.args) ? (msg.args as Record<string, unknown>) : {};
        this.enqueue(ws, { id: msg.id, name: msg.name, args, sessionId: typeof msg.session_id === 'string' ? msg.session_id : undefined, client: typeof msg.client === 'string' ? msg.client : undefined, session: typeof msg.session === 'string' ? msg.session : '' });
      } else if (msg.type === 'cancel' && typeof msg.id === 'string') {
        this.running.get(msg.id)?.abort();
      } else if (msg.type === 'session-end' && typeof msg.session === 'string') {
        this.opts.onSessionEnd?.(msg.session);
      }
    };
    ws.onclose = (ev) => {
      if (this.ws === ws) this.ws = null;
      this.abortAll();
      if (this.readyFlags.has(ws)) this.opts.onDisconnect?.();
      if (this.stopped) return;
      const reason = refused ?? (ev.code === CLOSE.auth ? 'auth' : ev.code === CLOSE.busy ? 'busy' : ev.code === CLOSE.version ? 'version' : null);
      this.opts.onStatus(reason ? { state: 'refused', reason } : { state: 'waiting' });
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.connect(), RETRY_MS[reason ?? 'waiting']);
    };
  }

  /** Browser actions on the same tabs cannot overlap: calls run one after another. */
  private enqueue(ws: WebSocket, call: BridgeCall) {
    const ctrl = new AbortController();
    this.running.set(call.id, ctrl);
    if (call.sessionId) this.terminalCalls.set(call.id, call.sessionId);
    this.queue = this.queue.then(async () => {
      let r: CallResult;
      if (ctrl.signal.aborted) r = { text: 'Cancelled.', error: true };
      else {
        try {
          r = await this.opts.run(call, ctrl.signal);
        } catch (e) {
          r = { text: `Error: ${(e as Error).message}`, error: true };
        }
      }
      this.terminalCalls.delete(call.id);
      if (!this.running.delete(call.id)) return;
      if (this.ready(ws)) ws.send(JSON.stringify({ type: 'result', id: call.id, ...r }));
    });
  }

  private abortAll() {
    for (const c of this.running.values()) c.abort();
  }
}
