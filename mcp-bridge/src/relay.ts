import { WebSocket } from 'ws';
import { MAX_PAYLOAD, parse, send, toResult, validTools, type Route } from './hub.ts';
import { CLOSE, makeProof, PROTOCOL_VERSION, randomHex, sameProof, validNonce, type CallResult, type WireTool } from './protocol.ts';

/** Why joining the hub failed. */
export class JoinError extends Error {
  readonly kind: 'refused' | 'auth' | 'version' | 'not-bridge';
  constructor(kind: JoinError['kind'], message: string) {
    super(message);
    this.kind = kind;
  }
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
  private opts: { port: number; token: string };

  constructor(opts: { port: number; token: string }) {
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
      const timer = setTimeout(() => fail(new JoinError('not-bridge', `Port ${this.opts.port} is in use by a program that is not a Browser Pilot bridge.`)), JOIN_MS);
      let expected = '';
      ws.on('error', (e: NodeJS.ErrnoException) => {
        if (e.code === 'ECONNREFUSED') fail(new JoinError('refused', `Nothing listens on port ${this.opts.port}.`));
        else fail(new JoinError('not-bridge', `Port ${this.opts.port} is in use by a program that is not a Browser Pilot bridge (${e.message}).`));
      });
      ws.on('close', (code) => {
        if (!ready) {
          if (code === CLOSE.auth) fail(new JoinError('auth', `The Browser Pilot bridge already running on port ${this.opts.port} has a different token. Give every MCP client the same BROWSER_PILOT_TOKEN.`));
          else if (code === CLOSE.version) fail(new JoinError('version', 'The bridge already running on this port is a different version; restart the MCP clients.'));
          else fail(new JoinError('refused', 'The bridge on this port closed the connection.'));
          return;
        }
        this.ws = null;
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
            const mine = randomHex();
            expected = await makeProof(this.opts.token, 'hub', msg.nonce, mine);
            send(ws, { type: 'auth', role: 'relay', nonce: mine, proof: await makeProof(this.opts.token, 'relay', msg.nonce, mine) });
          } else if (msg.type === 'ready' && expected) {
            // The hub must know the token too; anything else on this port gets nothing from us.
            if (!sameProof(msg.proof, expected)) return fail(new JoinError('auth', `The program on port ${this.opts.port} could not prove it has the token.`));
            ready = true;
            settled = true;
            clearTimeout(timer);
            this.ws = ws;
            resolve();
          } else fail(new JoinError('not-bridge', 'Unexpected handshake message.'));
          return;
        }
        if (msg.type === 'tools') {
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

  onTools(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onClose(listener: () => void) {
    this.closeListeners.add(listener);
  }

  call(name: string, args: Record<string, unknown>, client: string | undefined, signal?: AbortSignal): Promise<CallResult> {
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
      send(ws, { type: 'call', id, name, args, client });
    });
  }

  close() {
    this.ws?.close();
  }
}
