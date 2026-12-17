import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeProof, PROTOCOL_VERSION, randomHex, SESSION_PROOF_CAP } from '../../mcp-bridge/src/protocol';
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

  it('announces session proofs, passes register, answer, drop and end on, and sends challenges', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const token = randomHex(32);
    const events: unknown[][] = [];
    const link = new BridgeLink({
      port: 18741,
      token,
      onStatus: () => {},
      run: async () => ({ text: 'ok' }),
      onRegister: (...a) => events.push(['register', ...a]),
      onAnswer: (...a) => events.push(['answer', ...a]),
      onSessionDrop: (...a) => events.push(['drop', ...a]),
      onSessionEnd: (...a) => events.push(['end', ...a]),
    });
    link.challenge('aaaaaaaaaaaa', 'ff'.repeat(16));
    link.start();
    const ws = FakeWebSocket.last!;
    await authenticate(ws, token);
    expect(ws.sent.find((m) => m.type === 'auth')?.caps).toEqual([SESSION_PROOF_CAP]);
    // Nothing goes out before the hub proved the token.
    expect(ws.sent.some((m) => m.type === 'challenge')).toBe(false);

    await ws.deliver({ type: 'register', session: 's1', key: '04ab' });
    await ws.deliver({ type: 'answer', session: 's1', nonce: 'n', signature: 'sig' });
    await ws.deliver({ type: 'answer', session: 's1', nonce: 'n' });
    // A terminal claim comes with its proof or not at all.
    await ws.deliver({ type: 'answer', session: 's1', nonce: 'n2', signature: 'sig', terminal: 'T1', terminal_proof: 'mac' });
    await ws.deliver({ type: 'answer', session: 's1', nonce: 'n3', signature: 'sig', terminal: 'T1' });
    await ws.deliver({ type: 'answer', session: 's1', nonce: 'n4', signature: 'sig', terminal_proof: 'mac' });
    await ws.deliver({ type: 'session-drop', session: 's1' });
    await ws.deliver({ type: 'session-end', session: 's2' });
    await ws.deliver({ type: 'register', key: '04ab' });
    expect(events).toEqual([
      ['register', 's1', '04ab'],
      ['answer', 's1', 'n', 'sig', undefined],
      ['answer', 's1', 'n2', 'sig', { id: 'T1', proof: 'mac' }],
      ['answer', 's1', 'n3', 'sig', undefined],
      ['answer', 's1', 'n4', 'sig', undefined],
      ['drop', 's1'],
      ['end', 's2'],
    ]);
    link.challenge('aaaaaaaaaaaa', 'ff'.repeat(16));
    expect(ws.sent.at(-1)).toEqual({ type: 'challenge', session: 'aaaaaaaaaaaa', nonce: 'ff'.repeat(16) });
    link.stop();
  });

  it('a call held up before the queue (its session proof) does not hold up another session, and is cancelled there', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const token = randomHex(32);
    const ran: string[] = [];
    const held = new Map<string, () => void>();
    const link = new BridgeLink({
      port: 18741,
      token,
      onStatus: () => {},
      admit: (call, signal) =>
        call.session === 'slow'
          ? new Promise<void>((resolve) => {
              held.set(call.id, resolve);
              signal.addEventListener('abort', () => resolve());
            })
          : Promise.resolve(),
      run: async (call) => {
        ran.push(call.id);
        return { text: `done ${call.id}` };
      },
    });
    link.start();
    const ws = FakeWebSocket.last!;
    await authenticate(ws, token);
    await ws.deliver({ type: 'call', id: 's1', name: 'get_page', args: {}, session: 'slow' });
    await ws.deliver({ type: 'call', id: 'f1', name: 'get_page', args: {}, session: 'fast' });
    await vi.waitFor(() => expect(ran).toEqual(['f1']));
    expect(ws.sent.filter((m) => m.type === 'result').map((m) => m.id)).toEqual(['f1']);
    // Cancelled while held: it never runs.
    await ws.deliver({ type: 'cancel', id: 's1' });
    await vi.waitFor(() => expect(ws.sent.find((m) => m.type === 'result' && m.id === 's1')).toMatchObject({ text: 'Cancelled.', error: true }));
    expect(ran).toEqual(['f1']);
    // A held call that is let through runs in turn.
    await ws.deliver({ type: 'call', id: 's2', name: 'get_page', args: {}, session: 'slow' });
    held.get('s2')!();
    await vi.waitFor(() => expect(ran).toEqual(['f1', 's2']));
    link.stop();
  });

  it('cancels every running and queued call of one hub session, and no other', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const token = randomHex(32);
    const release: (() => void)[] = [];
    const link = new BridgeLink({
      port: 18741,
      token,
      onStatus: () => {},
      run: (call, signal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve({ text: `stopped ${call.id}`, error: true }));
          release.push(() => resolve({ text: `done ${call.id}` }));
        }),
    });
    link.start();
    const ws = FakeWebSocket.last!;
    await authenticate(ws, token);
    await ws.deliver({ type: 'call', id: 'old-1', name: 'click', args: {}, session: 'aaaaaaaaaaaa' });
    await ws.deliver({ type: 'call', id: 'old-2', name: 'click', args: {}, session: 'aaaaaaaaaaaa' });
    await ws.deliver({ type: 'call', id: 'other', name: 'click', args: {}, session: 'bbbbbbbbbbbb' });
    link.cancelSession('aaaaaaaaaaaa');
    const results = () => ws.sent.filter((m) => m.type === 'result');
    await vi.waitFor(() => expect(results().map((m) => m.id)).toEqual(['old-1', 'old-2']));
    expect(results()[0]).toMatchObject({ text: 'stopped old-1', error: true });
    expect(results()[1]).toMatchObject({ text: 'Cancelled.', error: true });
    await vi.waitFor(() => expect(release.length).toBe(2));
    release[1]();
    await vi.waitFor(() => expect(results().at(-1)).toMatchObject({ id: 'other', text: 'done other' }));
    link.stop();
  });
});
