import { afterEach, describe, expect, it, vi } from 'vitest';
import { BRIDGE_BUILD, HUB_CAPS, makeProof, PROTOCOL_VERSION, randomHex, SESSION_PROOF_CAP } from '../../mcp-bridge/src/protocol';
import { BridgeLink, MAX_QUEUED_CALLS_PER_SESSION, type BridgeCall, type LinkStatus } from '../../src/lib/bridge/link';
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
  await ws.deliver({ type: 'hello', v: PROTOCOL_VERSION, nonce: hubNonce, caps: [...HUB_CAPS], build: BRIDGE_BUILD });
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
    // Different hub sessions run side by side.
    await vi.waitFor(() => expect(controllers).toHaveLength(3));

    link.cancelTerminal('term-B');
    expect(controllers[1].signal.aborted).toBe(true);
    controllers[1].resolve('aborted');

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
    // An answer carries no terminal claim any more: whatever an old hub adds is ignored.
    await ws.deliver({ type: 'answer', session: 's1', nonce: 'n2', signature: 'sig', terminal: 'T1', terminal_proof: 'mac' });
    await ws.deliver({ type: 'session-drop', session: 's1' });
    await ws.deliver({ type: 'session-end', session: 's2' });
    await ws.deliver({ type: 'register', key: '04ab' });
    expect(events).toEqual([
      ['register', 's1', '04ab'],
      ['answer', 's1', 'n', 'sig'],
      ['answer', 's1', 'n2', 'sig'],
      ['drop', 's1'],
      ['end', 's2'],
    ]);
    link.challenge('aaaaaaaaaaaa', 'ff'.repeat(16));
    expect(ws.sent.at(-1)).toEqual({ type: 'challenge', session: 'aaaaaaaaaaaa', nonce: 'ff'.repeat(16) });
    link.stop();
  });

  it('proves a call that carries a call proof before it runs, in order, and runs one without or with a failed proof as a plain call', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const token = randomHex(32);
    const ran: BridgeCall[] = [];
    const proved: string[] = [];
    const link = new BridgeLink({
      port: 18741,
      token,
      onStatus: () => {},
      // The first proof takes longer to check than the second: the calls still run in the order they came.
      proveCall: async (call) => {
        proved.push(call.id);
        await new Promise((r) => setTimeout(r, call.id === 'p1' ? 20 : 0));
        return call.id === 'p3' ? { ...call, callProof: undefined } : { ...call, args: { proven: true }, provenSessionId: call.sessionId, callProof: undefined };
      },
      run: async (call) => {
        ran.push(call);
        return { text: call.id };
      },
    });
    link.start();
    const ws = FakeWebSocket.last!;
    await authenticate(ws, token);
    const proof = { tcall: '1766000000000.' + 'a'.repeat(32), targs: '{"proven":true}', tproof: 'b'.repeat(64) };
    await ws.deliver({ type: 'call', id: 'p1', name: 'click', args: { forged: 1 }, session: 'h', session_id: 'T1', ...proof });
    await ws.deliver({ type: 'call', id: 'p2', name: 'click', args: {}, session: 'h', session_id: 'T1', ...proof });
    await ws.deliver({ type: 'call', id: 'p3', name: 'click', args: { forged: 2 }, session: 'h', session_id: 'T1', ...proof });
    // No proof fields, or a proof without a well-formed session id: not checked, but not first either.
    await ws.deliver({ type: 'call', id: 'p4', name: 'click', args: {}, session: 'h', session_id: 'T1' });
    await ws.deliver({ type: 'call', id: 'p5', name: 'click', args: {}, session: 'h', session_id: 'bad id!', ...proof });
    await vi.waitFor(() => expect(ran).toHaveLength(5));
    expect(ran.map((c) => c.id)).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);
    expect(proved).toEqual(['p1', 'p2', 'p3']);
    expect(ran[0]).toMatchObject({ args: { proven: true }, provenSessionId: 'T1' });
    expect(ran[2]).toMatchObject({ args: { forged: 2 }, sessionId: 'T1' });
    expect(ran[2].provenSessionId).toBeUndefined();
    expect(ran[3].provenSessionId).toBeUndefined();
    expect(ran[4].provenSessionId).toBeUndefined();
    link.stop();
  });

  it('a cancel that comes while a call’s proof is checked stops it', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const token = randomHex(32);
    const ran: string[] = [];
    const link = new BridgeLink({
      port: 18741,
      token,
      onStatus: () => {},
      proveCall: async (call) => {
        await new Promise((r) => setTimeout(r, 10));
        return call;
      },
      run: async (call, signal) => {
        ran.push(call.id);
        return { text: signal.aborted ? 'aborted' : 'ran' };
      },
    });
    link.start();
    const ws = FakeWebSocket.last!;
    await authenticate(ws, token);
    const proof = { tcall: '1766000000000.' + 'a'.repeat(32), targs: '{}', tproof: 'b'.repeat(64) };
    await ws.deliver({ type: 'call', id: 'c1', name: 'click', args: {}, session: 'h', session_id: 'T1', ...proof });
    await ws.deliver({ type: 'cancel', id: 'c1' });
    await vi.waitFor(() => expect(ws.sent.some((m) => m.type === 'result' && m.id === 'c1')).toBe(true));
    expect(ws.sent.find((m) => m.type === 'result' && m.id === 'c1')).toMatchObject({ error: true, text: 'Cancelled.' });
    expect(ran).toEqual([]);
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
    // It takes its turn in the session's queue: admitted once the call before it is answered.
    await vi.waitFor(() => expect(held.has('s2')).toBe(true));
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

describe('BridgeLink queue limit', () => {
  const origWS = globalThis.WebSocket;
  afterEach(() => {
    vi.stubGlobal('WebSocket', origWS);
    FakeWebSocket.last = null;
  });

  it('answers a call beyond the per-session queue limit at once, and keeps the limit per session', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const token = randomHex(32);
    const link = new BridgeLink({ port: 18741, token, onStatus: () => {}, run: () => new Promise(() => {}) });
    link.start();
    const ws = FakeWebSocket.last!;
    await authenticate(ws, token);

    for (let i = 0; i < MAX_QUEUED_CALLS_PER_SESSION; i++) await ws.deliver({ type: 'call', id: `c${i}`, name: 'get_page', args: {}, client: 'x', session: 'hub-1' });
    expect(ws.sent.filter((m) => m.type === 'result')).toHaveLength(0);

    await ws.deliver({ type: 'call', id: 'extra', name: 'get_page', args: {}, client: 'x', session: 'hub-1' });
    const refused = ws.sent.filter((m) => m.type === 'result');
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ id: 'extra', error: true });
    expect(String(refused[0]!.text)).toMatch(/too many/i);

    // Another session is not held back by it.
    await ws.deliver({ type: 'call', id: 'other', name: 'get_page', args: {}, client: 'x', session: 'hub-2' });
    expect(ws.sent.filter((m) => m.type === 'result')).toHaveLength(1);
  });
});
