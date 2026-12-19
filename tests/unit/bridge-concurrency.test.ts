import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeProof, PROTOCOL_VERSION, randomHex } from '../../mcp-bridge/src/protocol';
import { BridgeLink, type BridgeCall } from '../../src/lib/bridge/link';
import { KeyedQueue } from '../../src/lib/bridge/session-queues';
import { runLock } from '../../src/lib/agent/runlock';
import { LaneDelegateTabs, LaneStore } from '../../src/lib/lane';
import type { DelegateLease } from '../../src/lib/delegate';

class FakeWebSocket {
  static OPEN = 1;
  static last: FakeWebSocket | null = null;
  readyState = 1;
  sent: Record<string, unknown>[] = [];
  onmessage: ((ev: { data: string }) => void | Promise<void>) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  constructor(public readonly url: string) {
    FakeWebSocket.last = this;
  }
  send(raw: string) {
    this.sent.push(JSON.parse(raw));
  }
  close() {
    this.readyState = 3;
  }
  async deliver(msg: Record<string, unknown>) {
    await this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

async function connect(opts: Partial<ConstructorParameters<typeof BridgeLink>[0]> & { run: ConstructorParameters<typeof BridgeLink>[0]['run'] }) {
  vi.stubGlobal('WebSocket', FakeWebSocket);
  const token = randomHex(32);
  const link = new BridgeLink({ port: 18741, token, onStatus: () => {}, ...opts });
  link.start();
  const ws = FakeWebSocket.last!;
  const hubNonce = randomHex();
  await ws.deliver({ type: 'hello', v: PROTOCOL_VERSION, nonce: hubNonce });
  const auth = ws.sent.find((m) => m.type === 'auth')!;
  await ws.deliver({ type: 'ready', proof: await makeProof(token, 'hub', hubNonce, auth.nonce as string) });
  return { link, ws };
}

const call = (ws: FakeWebSocket, id: string, session: string, extra: Record<string, unknown> = {}) => ws.deliver({ type: 'call', id, name: 'get_page', args: {}, session, ...extra });
const results = (ws: FakeWebSocket) => ws.sent.filter((m) => m.type === 'result').map((m) => m.id);

afterEach(() => {
  vi.unstubAllGlobals();
  FakeWebSocket.last = null;
  runLock.set(false);
});

/** A run the test finishes by hand. */
function gate() {
  const open = new Map<string, () => void>();
  const started: string[] = [];
  const run = (c: BridgeCall) => {
    started.push(c.id);
    return new Promise<{ text: string }>((resolve) => open.set(c.id, () => resolve({ text: `done ${c.id}` })));
  };
  return { open, started, run };
}

describe('KeyedQueue', () => {
  it('runs a key’s tasks in the order they were added and drops the key when it is empty', async () => {
    const q = new KeyedQueue();
    const order: string[] = [];
    void q.add('a', async () => { await new Promise((r) => setTimeout(r, 5)); order.push('a1'); });
    const last = q.add('a', async () => { order.push('a2'); });
    await last;
    expect(order).toEqual(['a1', 'a2']);
    await Promise.resolve();
    expect(q.size).toBe(0);
  });

  it('goes on after a task that throws', async () => {
    const q = new KeyedQueue();
    void q.add('a', async () => { throw new Error('x'); });
    const ran = vi.fn();
    await q.add('a', async () => ran());
    expect(ran).toHaveBeenCalled();
  });
});

describe('BridgeLink: a queue per session', () => {
  it('runs calls of two sessions at the same time', async () => {
    const g = gate();
    const { ws, link } = await connect({ run: g.run });
    await call(ws, 'a1', 'sess-a');
    await call(ws, 'b1', 'sess-b');
    await vi.waitFor(() => expect(g.started).toEqual(['a1', 'b1']));
    g.open.get('b1')!();
    await vi.waitFor(() => expect(results(ws)).toEqual(['b1']));
    g.open.get('a1')!();
    await vi.waitFor(() => expect(results(ws)).toEqual(['b1', 'a1']));
    link.stop();
  });

  it('keeps one session’s calls in the order they came, one at a time', async () => {
    const g = gate();
    const { ws, link } = await connect({ run: g.run });
    await call(ws, 'a1', 'sess-a');
    await call(ws, 'a2', 'sess-a');
    await call(ws, 'a3', 'sess-a');
    await vi.waitFor(() => expect(g.started).toEqual(['a1']));
    g.open.get('a1')!();
    await vi.waitFor(() => expect(g.started).toEqual(['a1', 'a2']));
    expect(g.started).not.toContain('a3');
    g.open.get('a2')!();
    await vi.waitFor(() => expect(g.started).toEqual(['a1', 'a2', 'a3']));
    g.open.get('a3')!();
    await vi.waitFor(() => expect(results(ws)).toEqual(['a1', 'a2', 'a3']));
    link.stop();
  });

  it('lets a stuck session hold up only itself, and still cancel its calls', async () => {
    const g = gate();
    const { ws, link } = await connect({ run: g.run });
    await call(ws, 'stuck1', 'sess-stuck');
    await call(ws, 'stuck2', 'sess-stuck');
    await call(ws, 'ok1', 'sess-ok');
    await vi.waitFor(() => expect(g.started).toEqual(['stuck1', 'ok1']));
    g.open.get('ok1')!();
    await call(ws, 'ok2', 'sess-ok');
    await vi.waitFor(() => expect(g.started).toContain('ok2'));
    g.open.get('ok2')!();
    await vi.waitFor(() => expect(results(ws)).toEqual(['ok1', 'ok2']));
    // The second call of the stuck session never started; cancelling the session answers it without running.
    expect(g.started).not.toContain('stuck2');
    link.cancelSession('sess-stuck');
    g.open.get('stuck1')!();
    await vi.waitFor(() => expect(results(ws)).toContain('stuck2'));
    expect(g.started).not.toContain('stuck2');
    link.stop();
  });

  it('answers a direct call at once, beside its session’s queue', async () => {
    const g = gate();
    const { ws, link } = await connect({ run: g.run, direct: (c) => c.name === 'stop_delegate' });
    await call(ws, 'a1', 'sess-a');
    await ws.deliver({ type: 'call', id: 'stop', name: 'stop_delegate', args: {}, session: 'sess-a' });
    await vi.waitFor(() => expect(g.started).toEqual(['a1', 'stop']));
    link.stop();
  });

  it('admits each call at its turn in its session’s queue, so a held session holds up only itself', async () => {
    const g = gate();
    const admitted: string[] = [];
    const release = new Map<string, () => void>();
    const { ws, link } = await connect({
      run: g.run,
      admit: (c) => {
        admitted.push(c.id);
        return c.session === 'slow' ? new Promise<void>((r) => release.set(c.id, r)) : Promise.resolve();
      },
    });
    await call(ws, 's1', 'slow');
    await call(ws, 's2', 'slow');
    await call(ws, 'f1', 'fast');
    await vi.waitFor(() => expect(g.started).toEqual(['f1']));
    expect(admitted).toEqual(['s1', 'f1']);
    release.get('s1')!();
    await vi.waitFor(() => expect(g.started).toEqual(['f1', 's1']));
    link.stop();
  });
});

describe('BridgeLink: proofs are checked in arrival order, before any queue', () => {
  it('checks one call at a time in the order they came, whatever session they are for, and dispatches in that order', async () => {
    const events: string[] = [];
    let checking = 0;
    let overlapped = false;
    const g = gate();
    const { ws, link } = await connect({
      run: g.run,
      proveCall: async (c) => {
        checking += 1;
        if (checking > 1) overlapped = true;
        events.push(`start ${c.id}`);
        // The first proof is the slowest: a later one must still wait for it.
        await new Promise((r) => setTimeout(r, c.id === 'p1' ? 30 : 1));
        events.push(`end ${c.id}`);
        checking -= 1;
        return c;
      },
    });
    const proof = { tcall: `${Date.now()}.${'a'.repeat(32)}`, targs: '{}', lproof: 'c'.repeat(128) };
    await call(ws, 'p1', 'sess-a', proof);
    await call(ws, 'p2', 'sess-b', proof);
    await call(ws, 'p3', 'sess-a', proof);
    await vi.waitFor(() => expect(g.started).toEqual(['p1', 'p2']));
    expect(overlapped).toBe(false);
    expect(events).toEqual(['start p1', 'end p1', 'start p2', 'end p2', 'start p3', 'end p3'].slice(0, events.length));
    g.open.get('p1')!();
    await vi.waitFor(() => expect(g.started).toEqual(['p1', 'p2', 'p3']));
    expect(events).toEqual(['start p1', 'end p1', 'start p2', 'end p2', 'start p3', 'end p3']);
    link.stop();
  });

  it('does not let a call without a proof pass one that is still being checked', async () => {
    const g = gate();
    const { ws, link } = await connect({
      run: g.run,
      proveCall: async (c) => {
        await new Promise((r) => setTimeout(r, 20));
        return c;
      },
    });
    const proof = { tcall: `${Date.now()}.${'a'.repeat(32)}`, targs: '{}', lproof: 'c'.repeat(128) };
    await call(ws, 'proven', 'sess-a', proof);
    await call(ws, 'plain', 'sess-a');
    await new Promise((r) => setTimeout(r, 5));
    expect(g.started).toEqual([]);
    await vi.waitFor(() => expect(g.started).toEqual(['proven']));
    link.stop();
  });
});

describe('workspace lock between sessions that reach the same workspace', () => {
  it('serializes calls into one workspace while another workspace runs freely', async () => {
    const order: string[] = [];
    const work = async (lane: string, name: string, ms: number) => {
      const release = (await runLock.take(lane)) as () => void;
      order.push(`start ${name}`);
      await new Promise((r) => setTimeout(r, ms));
      order.push(`end ${name}`);
      release();
    };
    await Promise.all([work('lane-a', 'a1', 20), work('lane-a', 'a2', 1), work('lane-b', 'b1', 5)]);
    // lane-b ran inside a1; a2 began only after a1 ended.
    expect(order.indexOf('start b1')).toBeLessThan(order.indexOf('end a1'));
    expect(order.indexOf('start a2')).toBeGreaterThan(order.indexOf('end a1'));
  });
});

describe('a delegated lane is named by the start that made it', () => {
  it('gives two overlapping starts their own names, not the last one set', async () => {
    const store = new LaneStore();
    const p1 = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' });
    const p2 = store.open({ kind: 'mcp', session: 's2', client: 'Codex' });
    store.claim(p1.id, 10);
    store.claim(p2.id, 20);
    let opened = 100;
    const tabs = new LaneDelegateTabs({
      store,
      clientName: (_run, _session, model) => `${model} (위임)`,
      // Both starts are inside openTab at the same time before either finishes.
      openTab: () => new Promise((r) => setTimeout(() => r(opened++), 5)),
      makeLease: () => ({}) as DelegateLease,
      parentOf: (s) => (s === 's1' ? p1.id : p2.id),
    });
    await Promise.all([tabs.lease('d1', { session: 's1', model: 'gemma' }), tabs.lease('d2', { session: 's2', model: 'qwen' })]);
    expect(store.laneOfRun('d1')!.name).toContain('gemma (위임)');
    expect(store.laneOfRun('d2')!.name).toContain('qwen (위임)');
  });
});
