import { WebSocket } from 'ws';
import { closed, MAX_PAYLOAD, parse, send, toResult, validTools, type Route } from './hub.ts';
import { BRIDGE_BUILD, CAP_HANDOVER, CLOSE, hubInfoOf, hubIsOlderThan, makeProof, PROTOCOL_VERSION, proveLaneCall, randomHex, sameProof, validNonce, validSessionId, type CallResult, type HubInfo, type SessionKey, type WireTool } from './protocol.ts';

/** Why joining the hub failed. */
export class JoinError extends Error {
  readonly kind: 'refused' | 'auth' | 'version' | 'not-bridge';
  constructor(kind: JoinError['kind'], message: string) {
    super(message);
    this.kind = kind;
  }
}

export interface RelayOptions {
  port: number;
  token: string;
  /** This process's session key; without one the relay never registers (an older client, in effect). */
  key?: SessionKey | null;
  /** This bridge's build (default BRIDGE_BUILD); only a test sets it. */
  build?: number;
  log?: (msg: string) => void;
}

const JOIN_MS = 4000;
const HUB_LEFT = 'The bridge this client went through stopped (its MCP client exited); the action may or may not have happened. Call the tool again in a moment.';

/**
 * A bridge whose port was taken by an earlier one (another MCP client's): it joins that hub over
 * the same authenticated WebSocket and sends its client's calls through it.
 */
export class Relay implements Route {
  tools: WireTool[] | null = null;
  private ws: WebSocket | null = null;
  private pending = new Map<string, (r: CallResult) => void>();
  private listeners = new Set<() => void>();
  private closeListeners = new Set<() => void>();
  private seq = 0;
  /** The session the hub gave this connection when it became ready; calls are signed for it. */
  private session: string | undefined;
  /** What the hub said about itself in `hello`. */
  hub: HubInfo = { caps: [] };
  private opts: RelayOptions;

  constructor(opts: RelayOptions) {
    this.opts = opts;
  }

  /** Resolves once the hub has proved it knows the token. */
  join(): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${this.opts.port}/`, { handshakeTimeout: JOIN_MS, maxPayload: MAX_PAYLOAD });
      let ready = false;
      let settled = false;
      const fail = (e: JoinError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ws.terminate();
        reject(e);
      };
      const timer = setTimeout(() => fail(new JoinError('not-bridge', `Port ${this.opts.port} is in use by a program that is not a Palinurus bridge.`)), JOIN_MS);
      let expected = '';
      ws.on('error', (e: NodeJS.ErrnoException) => {
        if (e.code === 'ECONNREFUSED') fail(new JoinError('refused', `Nothing listens on port ${this.opts.port}.`));
        else fail(new JoinError('not-bridge', `Port ${this.opts.port} is in use by a program that is not a Palinurus bridge (${e.message}).`));
      });
      ws.on('close', (code) => {
        if (!ready) {
          if (code === CLOSE.auth) fail(new JoinError('auth', `The Palinurus bridge already running on port ${this.opts.port} has a different token. Give every MCP client the same PALINURUS_TOKEN.`));
          else if (code === CLOSE.version) fail(new JoinError('version', 'The bridge already running on this port is a different version; restart the MCP clients.'));
          else fail(new JoinError('refused', 'The bridge on this port closed the connection.'));
          return;
        }
        this.ws = null;
        this.session = undefined;
        this.tools = null;
        const left = [...this.pending.values()];
        this.pending.clear();
        for (const deliver of left) deliver({ text: HUB_LEFT, error: true });
        for (const l of this.closeListeners) l();
      });
      ws.on('message', async (data) => {
        const msg = parse(data);
        if (!msg) return;
        if (!ready) {
          if (msg.type === 'hello') {
            if (msg.v !== PROTOCOL_VERSION) return fail(new JoinError('version', `The bridge on port ${this.opts.port} speaks protocol ${String(msg.v)}, this one ${PROTOCOL_VERSION}; restart the MCP clients.`));
            if (!validNonce(msg.nonce)) return fail(new JoinError('not-bridge', 'Bad handshake.'));
            this.hub = hubInfoOf(msg);
            const mine = randomHex();
            expected = await makeProof(this.opts.token, 'hub', msg.nonce, mine);
            send(ws, { type: 'auth', role: 'relay', nonce: mine, proof: await makeProof(this.opts.token, 'relay', msg.nonce, mine) });
          } else if (msg.type === 'ready' && expected) {
            // The hub must know the token too; anything else on this port gets nothing from us.
            if (!sameProof(msg.proof, expected)) return fail(new JoinError('auth', `The program on port ${this.opts.port} could not prove it has the token.`));
            ready = true;
            this.session = validSessionId(msg.session) ? msg.session : undefined;
            settled = true;
            clearTimeout(timer);
            this.ws = ws;
            // First after ready: the key this process proves its session with (§3.4).
            if (this.opts.key) send(ws, { type: 'register', key: this.opts.key.publicKey });
            this.askHandover(ws);
            resolve();
          } else fail(new JoinError('not-bridge', 'Unexpected handshake message.'));
          return;
        }
        if (msg.type === 'challenge') void this.answer(ws, msg);
        else if (msg.type === 'tools') {
          this.tools = msg.tools === null ? null : validTools(msg.tools);
          for (const l of this.listeners) l();
        } else if (msg.type === 'result' && typeof msg.id === 'string') {
          const deliver = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          deliver?.(toResult(msg));
        }
      });
    });
  }

  /**
   * A hub of an older build is replaced by this bridge when it can hand over; one that cannot (it
   * is older than the `handover` message) only gets a log line: the panel's notice tells the user.
   */
  private askHandover(ws: WebSocket) {
    const mine = this.opts.build ?? BRIDGE_BUILD;
    if (!hubIsOlderThan(this.hub, mine)) return;
    const hubName = this.hub.pid ? `the bridge on port ${this.opts.port} (PID ${this.hub.pid})` : `the bridge on port ${this.opts.port}`;
    if (this.hub.caps.includes(CAP_HANDOVER)) {
      this.opts.log?.(`${hubName} is older (build ${this.hub.build ?? 'unknown'}, this one ${mine}); asking it to hand over`);
      send(ws, { type: 'handover', build: mine });
    } else {
      this.opts.log?.(`${hubName} is an older version that cannot hand over: browser calls through it may fail. Restart the app that started it (an MCP client such as Codex or Claude Code).`);
    }
  }

  onTools(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onClose(listener: () => void) {
    this.closeListeners.add(listener);
  }

  async call(name: string, args: Record<string, unknown>, client: string | undefined, signal?: AbortSignal): Promise<CallResult> {
    const proof = await proveLaneCall(this.opts.key, this.session, name, args);
    return new Promise((resolve) => {
      const ws = this.ws;
      if (!ws) return resolve({ text: HUB_LEFT, error: true });
      if (signal?.aborted) return resolve({ text: 'Cancelled.', error: true });
      const id = String(++this.seq);
      const onAbort = () => {
        if (!this.pending.delete(id)) return;
        send(ws, { type: 'cancel', id });
        resolve({ text: 'Cancelled.', error: true });
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, (r) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(r);
      });
      send(ws, { type: 'call', id, name, args, client, ...proof });
    });
  }

  /** Says `bye` so the panel ends this session at once, then closes. */
  async close(): Promise<void> {
    const ws = this.ws;
    if (!ws) return;
    send(ws, { type: 'bye' });
    ws.close(1000, 'bye');
    await closed(ws);
  }

  /** Signs the panel's challenge for the session the hub names. Nothing else ever signs. */
  private async answer(ws: WebSocket, msg: Record<string, unknown>) {
    const { session, nonce } = msg;
    const key = this.opts.key;
    if (!key || !validSessionId(session) || !validNonce(nonce)) return;
    send(ws, { type: 'answer', nonce, signature: await key.sign(nonce, session) });
  }
}
