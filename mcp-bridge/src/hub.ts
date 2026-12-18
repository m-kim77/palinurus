import { createServer, type Server as HttpServer } from 'node:http';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import {
  BRIDGE_BUILD,
  CLOSE,
  HUB_CAPS,
  makeProof,
  PROTOCOL_VERSION,
  proveLaneCall,
  randomHex,
  sameProof,
  SESSION_PROOF_CAP,
  validNonce,
  validSessionId,
  validSessionKey,
  validSignature,
  type CallResult,
  type HubMessage,
  type PeerMessage,
  type PeerRole,
  type SessionKey,
  type WireTool,
} from './protocol.ts';

/** Where a bridge sends its client's calls: straight to the panel (hub) or through the hub (relay). */
export interface Route {
  /** The side panel's tools; null while no panel is connected. */
  readonly tools: WireTool[] | null;
  call(name: string, args: Record<string, unknown>, client: string | undefined, signal?: AbortSignal): Promise<CallResult>;
  /** Called when `tools` changes (a panel came or went, or its list changed). */
  onTools(listener: () => void): () => void;
  /** Ends this client's session cleanly (the panel cleans up at once) and closes. Resolves once flushed. */
  close(): Promise<void>;
}

/** How long a clean close waits for its last message to leave before it gives up. */
export const FLUSH_MS = 300;

export const MAX_PAYLOAD = 64 * 1024 * 1024;
const HANDSHAKE_MS = 5000;
const PING_MS = 15000;

export const NOT_CONNECTED =
  'Palinurus is not connected: open the Palinurus side panel in Chrome and turn on Settings → MCP connection (Claude Code · Codex), with the same token and port as this MCP server. Then call the tool again.';
const PANEL_LEFT = 'The Palinurus side panel disconnected during this call; the action may or may not have happened. Call get_page to see the current state.';

export function send(ws: WebSocket, msg: HubMessage | PeerMessage | Record<string, unknown>) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

export function parse(data: RawData): Record<string, unknown> | null {
  try {
    const v = JSON.parse(String(data));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

export function toResult(m: Record<string, unknown>): CallResult {
  const images = Array.isArray(m.images) ? m.images.filter((x): x is string => typeof x === 'string') : undefined;
  return { text: typeof m.text === 'string' ? m.text : '', images: images?.length ? images : undefined, error: m.error === true || undefined, declined: m.declined === true || undefined };
}

export function validTools(v: unknown): WireTool[] | null {
  if (!Array.isArray(v)) return null;
  const ok = v.every((t) => t && typeof t.name === 'string' && typeof t.description === 'string' && t.parameters && typeof t.parameters === 'object');
  return ok ? (v as WireTool[]) : null;
}

/** Fields the hub sets itself; a peer's own values for them are never passed on. */
const HUB_OWNED = new Set(['type', 'id', 'session']);

/** The panel said it understands session proofs (`register`, `challenge`, `answer`, `session-drop`). */
function provesSessions(auth: Record<string, unknown>): boolean {
  return Array.isArray(auth.caps) && auth.caps.includes(SESSION_PROOF_CAP);
}

/** Resolves when the socket has closed, or after `ms`. */
export function closed(ws: WebSocket, ms = FLUSH_MS): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    ws.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** The fields of `msg` the hub does not know or own, to pass on as they are. */
function extras(msg: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(msg).filter(([k]) => !HUB_OWNED.has(k)));
}

export interface HubOptions {
  port: number;
  token: string;
  log?: (msg: string) => void;
  /** This process's session key; without one its own session is never registered (a new lane each time). */
  key?: SessionKey | null;
  /** This hub's build (default BRIDGE_BUILD); only a test sets it. */
  build?: number;
  /** Called when a relay of a strictly newer build asked this hub to step down. The owner must then stepDown() and rejoin. */
  onHandover?: (build: number) => void;
}

const STEPPED_DOWN = 'The bridge this client was the hub of handed over to a newer one; the action did not happen. Call the tool again in a moment.';

interface Pending {
  /** `raw` is the panel's whole result message, so a relay's copy can keep its unknown fields. */
  deliver: (r: CallResult, raw?: Record<string, unknown>) => void;
  /** Set for a relay's call: where the answer goes and the id the relay knows it by. */
  relay?: WebSocket;
  relayId?: string;
}

/**
 * Listens on 127.0.0.1:<port>. Takes one side panel and any number of relays (bridges of other
 * MCP clients), and runs every call through the panel.
 */
export class Hub implements Route {
  tools: WireTool[] | null = null;
  private http: HttpServer;
  private wss: WebSocketServer;
  private panel: WebSocket | null = null;
  private relays = new Set<WebSocket>();
  private pending = new Map<string, Pending>();
  private listeners = new Set<() => void>();
  private alive = new WeakMap<WebSocket, boolean>();
  private seq = 0;
  /** The session of this process's own client, and of each relay's. */
  private session = randomHex(6);
  private sessions = new WeakMap<WebSocket, string>();
  /** Each relay's registered public key (one per connection). */
  private keys = new WeakMap<WebSocket, string>();
  /** Relays that said `bye`: their close ends the session instead of dropping it. */
  private leaving = new WeakSet<WebSocket>();
  /** The connected panel understands session proofs. */
  private panelProves = false;
  /** A handover was asked for and is under way; further requests are ignored (a hub steps down once). */
  private handingOver = false;
  private pinger?: ReturnType<typeof setInterval>;
  private opts: HubOptions;

  constructor(opts: HubOptions) {
    this.opts = opts;
    this.http = createServer((_req, res) => {
      res.writeHead(426, { 'Content-Type': 'text/plain' }).end('Palinurus MCP bridge (WebSocket only)\n');
    });
    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD });
    this.http.on('upgrade', (req, socket, head) => {
      // A web page can open a WebSocket to localhost too; its Origin gives it away. The extension's
      // pages send chrome-extension://…, other bridges (Node) send none. Both still need the token.
      const origin = req.headers.origin;
      if (origin && !origin.startsWith('chrome-extension://')) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws));
    });
  }

  /** Rejects with code EADDRINUSE when another bridge (or program) has the port. */
  listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      const onError = (e: Error) => {
        this.http.off('listening', onListening);
        reject(e);
      };
      const onListening = () => {
        this.http.off('error', onError);
        this.pinger = setInterval(() => this.ping(), PING_MS);
        resolve();
      };
      this.http.once('error', onError);
      this.http.once('listening', onListening);
      this.http.listen(this.opts.port, '127.0.0.1');
    });
  }

  get build(): number {
    return this.opts.build ?? BRIDGE_BUILD;
  }

  get port() {
    const a = this.http.address();
    return a && typeof a === 'object' ? a.port : this.opts.port;
  }

  onTools(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async call(name: string, args: Record<string, unknown>, client: string | undefined, signal?: AbortSignal): Promise<CallResult> {
    // This process's own call is signed for its own session like a relay's, so the panel can tell it from a hub's invention.
    const proof = this.panel ? await proveLaneCall(this.opts.key, this.session, name, args) : null;
    return new Promise((resolve) => {
      const panel = this.panel;
      if (!panel) return resolve({ text: NOT_CONNECTED, error: true });
      if (signal?.aborted) return resolve({ text: 'Cancelled.', error: true });
      const id = String(++this.seq);
      const onAbort = () => {
        if (!this.pending.delete(id)) return;
        send(panel, { type: 'cancel', id });
        resolve({ text: 'Cancelled.', error: true });
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        deliver: (r) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(r);
        },
      });
      send(panel, { type: 'call', id, name, args, client, session: this.session, ...proof });
    });
  }

  /** This process's client ends: the panel hears `session-end` for it before its socket closes. */
  async close(): Promise<void> {
    clearInterval(this.pinger);
    const panel = this.panel;
    for (const ws of this.wss.clients) if (ws !== panel) ws.terminate();
    this.wss.close();
    this.http.close();
    if (!panel) return;
    send(panel, { type: 'session-end', session: this.session });
    panel.close(1001, 'bridge exiting');
    await closed(panel);
    panel.terminate();
  }

  /**
   * Steps down for a newer bridge: the calls of this process's own client that wait for the panel
   * end with an error (the client calls again), then it closes like a clean exit, so the port is free at once.
   */
  async stepDown(): Promise<void> {
    for (const [id, p] of this.pending) {
      if (p.relay) continue;
      this.pending.delete(id);
      p.deliver({ text: STEPPED_DOWN, error: true });
    }
    await this.close();
  }

  private accept(ws: WebSocket) {
    const nonce = randomHex();
    let role: PeerRole | null = null;
    let authing = false;
    this.alive.set(ws, true);
    ws.on('pong', () => this.alive.set(ws, true));
    ws.on('error', () => {});
    const timer = setTimeout(() => ws.close(CLOSE.protocol, 'handshake timeout'), HANDSHAKE_MS);
    ws.on('close', () => clearTimeout(timer));
    send(ws, { type: 'hello', v: PROTOCOL_VERSION, nonce, caps: [...HUB_CAPS], build: this.build, pid: process.pid });
    ws.on('message', async (data) => {
      const msg = parse(data);
      if (!msg) return ws.close(CLOSE.protocol, 'not JSON');
      if (role === 'panel') return this.fromPanel(ws, msg);
      if (role === 'relay') return this.fromRelay(ws, msg);
      // Nothing but one auth before the hub has answered it.
      if (authing || msg.type !== 'auth' || (msg.role !== 'panel' && msg.role !== 'relay') || !validNonce(msg.nonce)) return ws.close(CLOSE.protocol, 'expected auth');
      authing = true;
      const who = msg.role;
      const expected = await makeProof(this.opts.token, who, nonce, msg.nonce);
      if (!sameProof(msg.proof, expected)) {
        this.opts.log?.(`refused a ${who}: wrong token`);
        return ws.close(CLOSE.auth, 'wrong token');
      }
      const proof = await makeProof(this.opts.token, 'hub', nonce, msg.nonce);
      if (ws.readyState !== WebSocket.OPEN) return;
      if (who === 'panel' && this.panel) return ws.close(CLOSE.busy, 'another side panel is connected');
      clearTimeout(timer);
      role = who;
      // A relay is told its session now, so it can sign its calls for it from the first one.
      const session = who === 'relay' ? randomHex(6) : undefined;
      send(ws, { type: 'ready', proof, session });
      if (who === 'panel') this.attachPanel(ws, provesSessions(msg));
      else this.attachRelay(ws, session!);
    });
  }

  private attachPanel(ws: WebSocket, proves: boolean) {
    this.panel = ws;
    this.panelProves = proves;
    this.opts.log?.('side panel connected');
    // Every session the panel may hear from, with the key its process registered.
    if (proves && this.opts.key) send(ws, { type: 'register', session: this.session, key: this.opts.key.publicKey });
    if (proves) for (const r of this.relays) this.announce(r);
    ws.on('close', () => {
      if (this.panel !== ws) return;
      this.panel = null;
      this.opts.log?.('side panel disconnected');
      const left = [...this.pending.values()];
      this.pending.clear();
      for (const p of left) p.deliver({ text: PANEL_LEFT, error: true });
      this.setTools(null);
    });
  }

  private attachRelay(ws: WebSocket, session: string) {
    this.relays.add(ws);
    this.sessions.set(ws, session);
    send(ws, { type: 'tools', tools: this.tools });
    ws.on('close', () => {
      this.relays.delete(ws);
      // Its client is gone: stop what it asked for.
      for (const [id, p] of this.pending) {
        if (p.relay !== ws) continue;
        this.pending.delete(id);
        if (this.panel) send(this.panel, { type: 'cancel', id });
      }
      // And tell the panel: a relay that said bye has ended; one that dropped may come back (§3.4).
      // An older panel only knows session-end.
      const session = this.sessions.get(ws);
      const ended = this.leaving.has(ws) || !this.panelProves;
      if (session && this.panel) send(this.panel, { type: ended ? 'session-end' : 'session-drop', session });
    });
  }

  /** Tells a panel that proves sessions which key a relay's session registered. */
  private announce(relay: WebSocket) {
    const key = this.keys.get(relay);
    const session = this.sessions.get(relay);
    if (key && session && this.panel && this.panelProves) send(this.panel, { type: 'register', session, key });
  }

  private fromPanel(ws: WebSocket, msg: Record<string, unknown>) {
    if (msg.type === 'challenge') void this.challenge(msg);
    else if (msg.type === 'tools') {
      const tools = validTools(msg.tools);
      if (!tools) return ws.close(CLOSE.protocol, 'bad tool list');
      this.setTools(tools);
    } else if (msg.type === 'result' && typeof msg.id === 'string') {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      p.deliver(toResult(msg), msg);
    }
  }

  /** Routes the panel's challenge to the session's process: this one, or the relay that registered it. */
  private async challenge(msg: Record<string, unknown>) {
    const { session, nonce } = msg;
    if (!validSessionId(session) || !validNonce(nonce)) return;
    const key = this.opts.key;
    if (session === this.session && key) {
      const panel = this.panel;
      const signature = await key.sign(nonce, session);
      if (panel && panel === this.panel) send(panel, { type: 'answer', session, nonce, signature });
      return;
    }
    for (const r of this.relays) {
      if (this.sessions.get(r) === session && this.keys.has(r)) send(r, { type: 'challenge', session, nonce });
    }
  }

  /** `register`, `answer` and `bye` from a relay. Returns whether the message was one of them. */
  private fromRelaySession(ws: WebSocket, msg: Record<string, unknown>): boolean {
    if (msg.type === 'register') {
      // One key per connection: a second register cannot swap it.
      if (!this.keys.has(ws) && validSessionKey(msg.key)) {
        this.keys.set(ws, msg.key);
        this.announce(ws);
      }
    } else if (msg.type === 'answer') {
      const session = this.sessions.get(ws);
      if (this.keys.has(ws) && session && validNonce(msg.nonce) && validSignature(msg.signature) && this.panel && this.panelProves) {
        send(this.panel, { type: 'answer', session, nonce: msg.nonce, signature: msg.signature });
      }
    } else if (msg.type === 'bye') {
      this.leaving.add(ws);
      ws.close(1000, 'bye');
    } else if (msg.type === 'handover') {
      this.handover(msg);
    } else return false;
    return true;
  }

  /** Only a strictly newer build gets the hub, and only once: a second request while stepping down is ignored. */
  private handover(msg: Record<string, unknown>) {
    const build = msg.build;
    if (this.handingOver || typeof build !== 'number' || !(build > this.build)) return;
    this.handingOver = true;
    this.opts.log?.(`a bridge of build ${build} (this one is ${this.build}) asked to take over; stepping down`);
    this.opts.onHandover?.(build);
  }

  private fromRelay(ws: WebSocket, msg: Record<string, unknown>) {
    if (this.fromRelaySession(ws, msg)) return;
    if (typeof msg.id !== 'string') return;
    const relayId = msg.id;
    if (msg.type === 'call' && typeof msg.name === 'string') {
      if (!this.panel) return send(ws, { type: 'result', id: relayId, text: NOT_CONNECTED, error: true });
      const id = String(++this.seq);
      this.pending.set(id, { relay: ws, relayId, deliver: (r, raw) => send(ws, { ...(raw ? extras(raw) : {}), type: 'result', id: relayId, ...r }) });
      const args = msg.args && typeof msg.args === 'object' && !Array.isArray(msg.args) ? (msg.args as Record<string, unknown>) : {};
      send(this.panel, { ...extras(msg), type: 'call', id, name: msg.name, args, client: typeof msg.client === 'string' ? msg.client : undefined, session: this.sessions.get(ws) });
    } else if (msg.type === 'cancel') {
      for (const [id, p] of this.pending) {
        if (p.relay !== ws || p.relayId !== relayId) continue;
        this.pending.delete(id);
        if (this.panel) send(this.panel, { type: 'cancel', id });
        send(ws, { type: 'result', id: relayId, text: 'Cancelled.', error: true });
      }
    }
  }

  private setTools(tools: WireTool[] | null) {
    this.tools = tools;
    for (const r of this.relays) send(r, { type: 'tools', tools });
    for (const l of this.listeners) l();
  }

  /** Drops sockets that stopped answering (a panel whose window was killed, a frozen bridge). */
  private ping() {
    for (const ws of this.wss.clients) {
      if (this.alive.get(ws) === false) {
        ws.terminate();
        continue;
      }
      this.alive.set(ws, false);
      ws.ping();
    }
  }
}
