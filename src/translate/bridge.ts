// The content script's line to the service worker: requests with ids over a
// long-lived port, cancellation, keep-alive pings, and one reconnect when the
// worker was restarted mid-request.
import { PORT_NAME, type PortRequest, type PortResponse } from '../lib/translate/protocol';

type Pending = { resolve: (r: PortResponse) => void; reject: (e: Error) => void; req: PortRequest; retried: boolean };
type Body<K extends PortRequest['kind']> = Omit<Extract<PortRequest, { kind: K }>, 'id'>;

export class ContextGone extends Error {}

export class Bridge {
  private port?: chrome.runtime.Port;
  private seq = 0;
  private pending = new Map<number, Pending>();
  private pinger?: ReturnType<typeof setInterval>;

  /** False once the extension was reloaded or removed: this script is orphaned. */
  alive(): boolean {
    try {
      return !!chrome.runtime?.id;
    } catch {
      return false;
    }
  }

  private connect(): chrome.runtime.Port {
    if (this.port) return this.port;
    if (!this.alive()) throw new ContextGone('extension context invalidated');
    const port = chrome.runtime.connect({ name: PORT_NAME });
    port.onMessage.addListener((res: PortResponse) => {
      const p = this.pending.get(res.id);
      if (!p) return;
      this.pending.delete(res.id);
      p.resolve(res);
      this.idle();
    });
    port.onDisconnect.addListener(() => {
      this.port = undefined;
      // The worker restarted: send the open requests again once.
      const open = [...this.pending.entries()];
      for (const [id, p] of open) {
        if (p.retried || !this.alive()) {
          this.pending.delete(id);
          p.reject(this.alive() ? new Error('disconnected') : new ContextGone('extension context invalidated'));
        } else {
          p.retried = true;
          setTimeout(() => {
            try {
              if (this.pending.has(id)) this.connect().postMessage(p.req);
            } catch (e) {
              this.pending.delete(id);
              p.reject(e as Error);
            }
          }, 300);
        }
      }
      this.idle();
    });
    this.port = port;
    return port;
  }

  private idle() {
    if (this.pending.size && !this.pinger) {
      this.pinger = setInterval(() => {
        try {
          this.port?.postMessage({ kind: 'ping' } satisfies PortRequest);
        } catch {
          /* reconnects on the next request */
        }
      }, 15_000);
    } else if (!this.pending.size && this.pinger) {
      clearInterval(this.pinger);
      this.pinger = undefined;
    }
  }

  request<K extends PortRequest['kind']>(body: Body<K>, signal?: AbortSignal): Promise<PortResponse> {
    const id = ++this.seq;
    const req = { ...body, id } as unknown as PortRequest;
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error('aborted'));
      this.pending.set(id, { resolve, reject, req, retried: false });
      signal?.addEventListener(
        'abort',
        () => {
          if (!this.pending.delete(id)) return;
          try {
            this.port?.postMessage({ kind: 'cancel', id } satisfies PortRequest);
          } catch {
            /* gone anyway */
          }
          reject(new Error('aborted'));
          this.idle();
        },
        { once: true },
      );
      try {
        this.connect().postMessage(req);
      } catch (e) {
        this.pending.delete(id);
        reject(e as Error);
      }
      this.idle();
    });
  }

  close() {
    for (const p of this.pending.values()) p.reject(new Error('aborted'));
    this.pending.clear();
    this.idle();
    try {
      this.port?.disconnect();
    } catch {
      /* ignore */
    }
    this.port = undefined;
  }
}
