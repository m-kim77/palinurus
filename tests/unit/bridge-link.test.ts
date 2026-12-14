import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeProof, PROTOCOL_VERSION, randomHex } from '../../mcp-bridge/src/protocol';
import { BridgeLink, type BridgeCall, type LinkStatus } from '../../src/lib/bridge/link';
import { PANEL_CLOSED, waitingCards } from '../../src/sidepanel/bridge-ask';

class FakeWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static last: FakeWebSocket | null = null;
  readyState = FakeWebSocket.OPEN;
  sent: Record<string, unknown>[] = [];
  onmessage: ((ev: { data: string }) => void | Promise<void>) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;

  constructor(public readonly url: string) {
    FakeWebSocket.last = this;
  }

  send(raw: string) {
    this.sent.push(JSON.parse(raw));
  }

  close(code = 1000) {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code });
  }

  async deliver(msg: Record<string, unknown>) {
    await this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

async function authenticate(ws: FakeWebSocket, token: string) {
  const hubNonce = randomHex();
  await ws.deliver({ type: 'hello', v: PROTOCOL_VERSION, nonce: hubNonce });
  const auth = ws.sent.find((m) => m.type === 'auth');
  if (!auth) throw new Error('panel did not send auth');
  const hubProof = await makeProof(token, 'hub', hubNonce, auth.nonce as string);
  await ws.deliver({ type: 'ready', proof: hubProof });
}

describe('BridgeLink', () => {
  const origWS = globalThis.WebSocket;

  afterEach(() => {
    vi.stubGlobal('WebSocket', origWS);
    FakeWebSocket.last = null;
  });

  it('passes session_id to calls, flushes waiting cards on closeCards without duplicate replies, and cancels only the targeted terminal session', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const token = randomHex(32);
    const statuses: LinkStatus[] = [];
    const seen: BridgeCall[] = [];
    const controllers: Array<{ id: string; signal: AbortSignal; resolve: (text: string) => void; reject: (err: Error) => void }> = [];

    const link = new BridgeLink({
      port: 18741,
      token,
      onStatus: (s) => statuses.push(s),
      run: (call, signal) => {
        seen.push(call);
        return new Promise((resolve, reject) => {
          controllers.push({
            id: call.id,
            signal,
            resolve: (text) => resolve({ text }),
            reject,
          });
        });
      },
    });
    link.start();
    const ws = FakeWebSocket.last!;
    await authenticate(ws, token);
    expect(statuses.at(-1)).toEqual({ state: 'connected' });

    // Enqueue a call with session_id that waits on a user card.
    await ws.deliver({ type: 'call', id: 'c-card', name: 'ask_user_info', args: {}, client: 'claude-code', session: 'hub-1', session_id: 'term-A' });
    await vi.waitFor(() => expect(controllers).toHaveLength(1));
    expect(seen[0]).toMatchObject({ id: 'c-card', sessionId: 'term-A', client: 'claude-code', session: 'hub-1' });

    // Panel closes while card is open: closeCards sends immediate error result and avoids duplicate when promise rejects.
    waitingCards.add(controllers[0].signal);
    link.closeCards(waitingCards, PANEL_CLOSED);
    const resultsAfterClose = ws.sent.filter((m) => m.type === 'result' && m.id === 'c-card');
    expect(resultsAfterClose).toEqual([{ type: 'result', id: 'c-card', error: true, text: PANEL_CLOSED }]);

    controllers[0].reject(new Error(PANEL_CLOSED));
    await new Promise((r) => setTimeout(r, 0));
    expect(ws.sent.filter((m) => m.type === 'result' && m.id === 'c-card')).toHaveLength(1);

    // Enqueue two calls from different terminal sessions; cancelTerminal aborts only term-B.
    await ws.deliver({ type: 'call', id: 'c-b', name: 'click', args: {}, session: 'hub-1', session_id: 'term-B' });
    await ws.deliver({ type: 'call', id: 'c-c', name: 'get_page', args: {}, session: 'hub-2', session_id: 'term-C' });
    await vi.waitFor(() => expect(controllers).toHaveLength(2));

    link.cancelTerminal('term-B');
    expect(controllers[1].signal.aborted).toBe(true);
    controllers[1].resolve('aborted');

    await vi.waitFor(() => expect(controllers).toHaveLength(3));
    expect(controllers[2].signal.aborted).toBe(false);
    controllers[2].resolve('ok-c');
    await vi.waitFor(() => expect(ws.sent).toContainEqual({ type: 'result', id: 'c-c', text: 'ok-c' }));

    link.stop();
  });
});
