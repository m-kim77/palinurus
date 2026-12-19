import { Hub, NOT_CONNECTED, type Route } from './hub.ts';
import { MIN_TOKEN_LENGTH, newSessionKey, type CallResult, type SessionKey, type WireTool } from './protocol.ts';
import { JoinError, Relay } from './relay.ts';

export interface BridgeOptions {
  port: number;
  token: string;
  log?: (msg: string) => void;
  /** How long a call waits for the side panel to (re)connect before it gives up (ms). */
  waitMs?: number;
  /** This bridge's build (default BRIDGE_BUILD); only a test sets it. */
  build?: number;
}

/** After stepping down for a newer bridge this one does not try to become the hub for this long: it rejoins as a relay. */
const HANDOVER_GRACE_MS = 5000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jitter = (ms: number) => ms + Math.floor(Math.random() * ms);

export const NO_TOKEN =
  'PALINURUS_TOKEN is not set (or too short) for this MCP server. Copy the token from the Palinurus side panel (Settings → MCP connection) into the server\'s env in .mcp.json or ~/.codex/config.toml, then restart the MCP client.';

/**
 * One per MCP client process. Becomes the hub when the port is free, otherwise joins the hub as a
 * relay; when that hub exits, it tries to become the hub itself. So Claude Code, Codex and any
 * other client can run at the same time on one port, in any order.
 */
export class Bridge {
  private route: Route | null = null;
  private listeners = new Set<() => void>();
  private offRoute?: () => void;
  private closed = false;
  private establishing = false;
  /** Until then this bridge only joins as a relay (it just handed the hub to a newer bridge). */
  private noHubUntil = 0;
  /** This process's session key, made once at start and kept in memory only (§3.4). */
  private key: Promise<SessionKey | null> | null = null;
  /** Why there is no route right now, in words for the model. */
  problem = '';
  readonly opts: BridgeOptions;

  constructor(opts: BridgeOptions) {
    this.opts = opts;
    if (opts.token.length < MIN_TOKEN_LENGTH) this.problem = NO_TOKEN;
  }

  get role(): 'hub' | 'relay' | null {
    return this.route instanceof Hub ? 'hub' : this.route instanceof Relay ? 'relay' : null;
  }

  /** The side panel's tools, or null while none is connected (or no route yet). */
  get tools(): WireTool[] | null {
    return this.route?.tools ?? null;
  }

  onTools(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  start() {
    if (this.problem === NO_TOKEN) {
      this.opts.log?.(NO_TOKEN);
      return;
    }
    this.key ??= newSessionKey().catch((e: Error) => {
      this.opts.log?.(`no session key (${e.message}); this client's tabs will not survive a bridge change`);
      return null;
    });
    void this.establish();
  }

  async call(name: string, args: Record<string, unknown>, client: string | undefined, signal?: AbortSignal): Promise<CallResult> {
    if (this.problem === NO_TOKEN) return { text: NO_TOKEN, error: true };
    // The panel may be reconnecting (panel reloaded, or a relay just took over as hub).
    const until = Date.now() + (this.opts.waitMs ?? 8000);
    while (!this.route?.tools && Date.now() < until && !signal?.aborted && !this.closed) await sleep(150);
    if (!this.route) return { text: this.problem || NOT_CONNECTED, error: true };
    return this.route.call(name, args, client, signal);
  }

  /** Ends this client's session cleanly; resolves once the last message has left (or a short wait). */
  close(): Promise<void> {
    this.closed = true;
    this.offRoute?.();
    const route = this.route;
    this.route = null;
    return route?.close() ?? Promise.resolve();
  }

  private use(route: Route) {
    this.route = route;
    this.problem = '';
    this.offRoute = route.onTools(() => this.changed());
    this.changed();
  }

  private drop(route: Route) {
    if (this.route !== route) return;
    this.offRoute?.();
    this.route = null;
    this.changed();
  }

  private changed() {
    for (const l of this.listeners) l();
  }

  /** A newer bridge asked for the hub: free the port, then come back as a relay of the new hub. */
  private async handOver(hub: Hub) {
    if (this.route !== hub || this.closed) return;
    this.noHubUntil = Date.now() + HANDOVER_GRACE_MS;
    this.drop(hub);
    await hub.stepDown();
    if (!this.closed) void this.establish();
  }

  private async establish() {
    if (this.establishing) return;
    this.establishing = true;
    try {
      const key = await this.key;
      while (!this.closed) {
        const { port, token, log, build } = this.opts;
        const hub: Hub = new Hub({ port, token, log, key, build, onHandover: () => void this.handOver(hub) });
        try {
          if (Date.now() < this.noHubUntil) throw Object.assign(new Error('handed over'), { code: 'EADDRINUSE' });
          await hub.listen();
          if (this.closed) return void hub.close();
          log?.(`listening on 127.0.0.1:${port} (hub)`);
          this.use(hub);
          return;
        } catch (e) {
          void hub.close();
          if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') {
            this.problem = `The Palinurus bridge cannot listen on 127.0.0.1:${port}: ${(e as Error).message}`;
            log?.(this.problem);
            await sleep(5000);
            continue;
          }
        }
        // The port is taken: by the bridge of another MCP client, we hope.
        const relay = new Relay({ port, token, key, build, log });
        try {
          await relay.join();
          if (this.closed) return void relay.close();
          log?.(`joined the bridge on port ${port} (relay)`);
          relay.onClose(() => {
            log?.('the hub went away; taking over');
            this.drop(relay);
            // Several relays race for the port; the loser joins the winner.
            if (!this.closed) setTimeout(() => void this.establish(), jitter(150));
          });
          this.use(relay);
          return;
        } catch (e) {
          const err = e as JoinError;
          this.problem = err.message;
          // The hub may have just exited (refused): try to take the port at once. Anything else waits.
          if (err.kind !== 'refused') log?.(err.message);
          await sleep(err.kind === 'refused' ? jitter(100) : 3000);
        }
      }
    } finally {
      this.establishing = false;
    }
  }
}
