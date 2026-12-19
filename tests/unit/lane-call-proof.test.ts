import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeProof, newSessionKey, PROTOCOL_VERSION, proveLaneCall, randomHex, type SessionKey } from '../../mcp-bridge/src/protocol';
import { BridgeLink, type BridgeCall } from '../../src/lib/bridge/link';
import { CALL_PROOF_WINDOW_MS } from '../../src/lib/bridge/call-stamps';
import { McpLanes, scopeOf } from '../../src/lib/bridge/mcp-lanes';
import { terminalSecrets } from '../../src/lib/bridge/terminal-secrets';
import { LaneStore, type Lane } from '../../src/lib/lane';

// Per-call lane proof (workspaces §3.4): a call is a lane's own only when it is signed under the
// key its hub session registered; anything else lands in a separate, unproven lane.

const S1 = 'a1a1a1a1a1a1';
const S2 = 'b2b2b2b2b2b2';
const S3 = 'c3c3c3c3c3c3';

function setup() {
  const store = new LaneStore();
  const challenges: { session: string; nonce: string }[] = [];
  const ended: string[] = [];
  const lanes = new McpLanes({ store, challenge: (session, nonce) => challenges.push({ session, nonce }), onEnded: (lane) => ended.push(lane) });
  /** A process registers its key and answers the panel's challenge, as a relay does. */
  const prove = async (session: string, key: SessionKey) => {
    lanes.register(session, key.publicKey);
    const { nonce } = challenges.filter((c) => c.session === session).at(-1)!;
    expect(await lanes.answer(session, nonce, await key.sign(nonce, session))).toBe(true);
  };
  /** What the link hands over for a call the process `key` made for `session`, as the hub passed it on. */
  const signed = async (session: string, key: SessionKey, args: Record<string, unknown> = { ref: 4 }, over: { id?: string; name?: string; now?: number; hubSession?: string; hubArgs?: Record<string, unknown> } = {}): Promise<BridgeCall> => {
    const name = over.name ?? 'click';
    const proof = (await proveLaneCall(key, session, name, args, over.now ?? Date.now()))!;
    return { id: over.id ?? 'c1', name, args: over.hubArgs ?? args, session: over.hubSession ?? session, callProof: { stamp: proof.tcall, argsText: proof.targs, laneProof: proof.lproof } };
  };
  const unsigned = (session: string, args: Record<string, unknown> = { ref: 4 }): BridgeCall => ({ id: 'u1', name: 'click', args, session });
  /** The lane a call lands in once checked, as the panel resolves it. */
  const landing = async (call: BridgeCall): Promise<{ call: BridgeCall; lane: Lane }> => {
    const checked = await lanes.proveCall(call);
    const found = await lanes.laneFor(checked.session, 'claude-code', undefined, scopeOf(checked));
    if (!found.ok) throw new Error(found.reason);
    return { call: checked, lane: found.lane };
  };
  return { store, lanes, prove, signed, unsigned, landing, ended };
}

beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }));
afterEach(() => vi.useRealTimers());

describe('a call signed by its session’s process', () => {
  it('is that session’s call: it lands in the proven lane and runs with the signed arguments, whatever the hub passed as args', async () => {
    const t = setup();
    const key = await newSessionKey();
    await t.prove(S1, key);
    const first = await t.landing(await t.signed(S1, key));
    expect(first.call.laneProven).toBe(true);
    const second = await t.landing(await t.signed(S1, key, { ref: 4 }, { id: 'c2', hubArgs: { ref: 999 } }));
    expect(second.call.laneProven).toBe(true);
    expect(second.call.args).toEqual({ ref: 4 });
    expect(second.lane.id).toBe(first.lane.id);
  });
});

describe('a hub that cannot sign', () => {
  it('injecting an unsigned call into a proven session’s lane gets a new lane, never the proven one', async () => {
    const t = setup();
    const key = await newSessionKey();
    await t.prove(S1, key);
    const own = await t.landing(await t.signed(S1, key));
    const injected = await t.landing(t.unsigned(S1, { ref: 666 }));
    expect(injected.call.laneProven).toBeUndefined();
    expect(injected.call.args).toEqual({ ref: 666 });
    expect(injected.lane.id).not.toBe(own.lane.id);
    expect(t.store.get(own.lane.id)).toBe(own.lane);
    // The unproven lane is one lane for the session: a second injected call joins it, not the proven one.
    expect((await t.landing(t.unsigned(S1))).lane.id).toBe(injected.lane.id);
    // And the proven lane still answers its own calls.
    expect((await t.landing(await t.signed(S1, key, { ref: 1 }, { id: 'c3' }))).lane.id).toBe(own.lane.id);
  });

  it('relabelling a call signed for one session to another proven session leaves it unproven there', async () => {
    const t = setup();
    const [k1, k2] = [await newSessionKey(), await newSessionKey()];
    await t.prove(S1, k1);
    await t.prove(S2, k2);
    const lane1 = (await t.landing(await t.signed(S1, k1))).lane;
    const lane2 = (await t.landing(await t.signed(S2, k2))).lane;
    // S1's genuine call, handed to the panel as S2's.
    const moved = await t.landing(await t.signed(S1, k1, { ref: 4 }, { id: 'm', hubSession: S2 }));
    expect(moved.call.laneProven).toBeUndefined();
    expect(moved.lane.id).not.toBe(lane2.id);
    expect(moved.lane.id).not.toBe(lane1.id);
    // Signed by the other key for its own session but named as S1's: also unproven.
    const wrongKey = await t.landing(await t.signed(S2, k2, { ref: 4 }, { id: 'w', hubSession: S1 }));
    expect(wrongKey.call.laneProven).toBeUndefined();
    expect(wrongKey.lane.id).not.toBe(lane1.id);
  });

  it('a call moved to a session that registered no key is that session’s lane, as before (nothing to protect)', async () => {
    const t = setup();
    const key = await newSessionKey();
    await t.prove(S1, key);
    const moved = await t.landing(await t.signed(S1, key, { ref: 4 }, { hubSession: S3 }));
    expect(moved.call.laneProven).toBeUndefined();
    const plain = await t.landing(t.unsigned(S3));
    expect(plain.lane.id).toBe(moved.lane.id);
  });

  it('changed arguments break the signature: the call is unproven and its (changed) args count for nothing', async () => {
    const t = setup();
    const key = await newSessionKey();
    await t.prove(S1, key);
    const call = await t.signed(S1, key, { ref: 4 });
    const changed = { ...call, callProof: { ...call.callProof!, argsText: '{"ref":5}' } };
    const got = await t.landing(changed);
    expect(got.call.laneProven).toBeUndefined();
    // Another tool name breaks it too.
    const renamed = await t.landing({ ...(await t.signed(S1, key)), name: 'type', id: 'r' });
    expect(renamed.call.laneProven).toBeUndefined();
    expect(renamed.lane.id).toBe(got.lane.id);
  });

  it('a replayed call is unproven the second time, and a forged copy cannot burn the real call’s stamp', async () => {
    const t = setup();
    const key = await newSessionKey();
    await t.prove(S1, key);
    const call = await t.signed(S1, key);
    const forged = { ...call, callProof: { ...call.callProof!, laneProof: 'f'.repeat(128) } };
    expect((await t.lanes.proveCall(forged)).laneProven).toBeUndefined();
    expect((await t.lanes.proveCall(call)).laneProven).toBe(true);
    expect((await t.lanes.proveCall(call)).laneProven).toBeUndefined();
    // Two copies checked together: only one is proven.
    const twin = await t.signed(S1, key, { ref: 7 }, { id: 'twin' });
    const [a, b] = await Promise.all([t.lanes.proveCall(twin), t.lanes.proveCall({ ...twin, id: 'twin2' })]);
    expect([a.laneProven, b.laneProven].filter(Boolean)).toHaveLength(1);
  });

  it('a stamp older than two minutes (or that far ahead) is unproven; one just inside the window is proven', async () => {
    const t = setup();
    const key = await newSessionKey();
    await t.prove(S1, key);
    const now = Date.now();
    const old = await t.signed(S1, key, { ref: 1 }, { now: now - CALL_PROOF_WINDOW_MS - 1 });
    const ahead = await t.signed(S1, key, { ref: 2 }, { now: now + CALL_PROOF_WINDOW_MS + 1 });
    const edge = await t.signed(S1, key, { ref: 3 }, { now: now - CALL_PROOF_WINDOW_MS + 1000 });
    expect((await t.lanes.proveCall(old)).laneProven).toBeUndefined();
    expect((await t.lanes.proveCall(ahead)).laneProven).toBeUndefined();
    expect((await t.lanes.proveCall(edge)).laneProven).toBe(true);
    // A delayed genuine call goes stale: held by a hub for more than the window, it is no longer the lane's own.
    const held = await t.signed(S1, key, { ref: 4 }, { id: 'held' });
    vi.advanceTimersByTime(CALL_PROOF_WINDOW_MS + 1);
    expect((await t.lanes.proveCall(held)).laneProven).toBeUndefined();
  });
});

describe('an old relay that sends no per-call signature', () => {
  it('works, but every call is unproven: it gets the session’s unproven lane, not the lane its key proved', async () => {
    const t = setup();
    const key = await newSessionKey();
    await t.prove(S1, key);
    const a = await t.landing(t.unsigned(S1));
    const b = await t.landing({ ...t.unsigned(S1), id: 'u2' });
    expect(a.call.laneProven).toBeUndefined();
    expect(b.lane.id).toBe(a.lane.id);
    expect(a.lane.kind).toBe('mcp');
    // A signed call of the same session still has the proven lane to itself.
    const own = await t.landing(await t.signed(S1, key));
    expect(own.lane.id).not.toBe(a.lane.id);
  });

  it('a keyless old relay keeps its one lane for all its calls, as before', async () => {
    const t = setup();
    const a = await t.landing(t.unsigned(S3));
    const b = await t.landing({ ...t.unsigned(S3), id: 'u2' });
    expect(b.lane.id).toBe(a.lane.id);
  });

  it('the unproven lane does not wait for the session’s proof', async () => {
    const t = setup();
    const key = await newSessionKey();
    t.lanes.register(S1, key.publicKey);
    const found = await t.lanes.laneFor(S1, 'claude-code', undefined, { unproven: true });
    expect(found.ok).toBe(true);
  });
});

describe('the unproven lane follows its session', () => {
  it('ends with the session at once, on a drop (the proven lane waits for its return) and on an end', async () => {
    const t = setup();
    const [k1, k2] = [await newSessionKey(), await newSessionKey()];
    await t.prove(S1, k1);
    await t.prove(S2, k2);
    const own1 = (await t.landing(await t.signed(S1, k1))).lane;
    const shadow1 = (await t.landing(t.unsigned(S1))).lane;
    const shadow2 = (await t.landing(t.unsigned(S2))).lane;
    t.lanes.drop(S1);
    expect(t.store.get(shadow1.id)?.done).toBe(true);
    expect(t.store.get(own1.id)?.done).toBe(false);
    t.lanes.end(S2);
    expect(t.store.get(shadow2.id)?.done).toBe(true);
    // A late unsigned call under an ended session is refused, as any call of it.
    expect(await t.lanes.laneFor(S1, 'claude-code', undefined, { unproven: true })).toEqual({ ok: false, reason: 'gone' });
  });

  it('a proven process that comes back on a new session gets its lane back by signed calls, and its injected lane is gone', async () => {
    const t = setup();
    const key = await newSessionKey();
    await t.prove(S1, key);
    const own = (await t.landing(await t.signed(S1, key))).lane;
    const shadow = (await t.landing(t.unsigned(S1))).lane;
    t.lanes.drop(S1);
    await t.prove(S3, key);
    const back = await t.landing(await t.signed(S3, key));
    expect(back.call.laneProven).toBe(true);
    expect(back.lane.id).toBe(own.id);
    expect(t.store.get(shadow.id)?.done).toBe(true);
  });
});

describe('in order, through the link', () => {
  const origWS = globalThis.WebSocket;
  afterEach(() => vi.stubGlobal('WebSocket', origWS));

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
    close() {}
    async deliver(msg: Record<string, unknown>) {
      await this.onmessage?.({ data: JSON.stringify(msg) });
    }
  }

  it('checks calls one after another in arrival order: of two copies of a call the first one wins, and a slow check never lets a later call pass', async () => {
    vi.useRealTimers();
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const t = setup();
    const key = await newSessionKey();
    await t.prove(S1, key);
    const token = randomHex(32);
    const ran: BridgeCall[] = [];
    const slow = new Set<string>();
    const link = new BridgeLink({
      port: 18741,
      token,
      onStatus: () => {},
      // The first check takes longer than the others.
      proveCall: async (call) => {
        if (slow.has(call.id)) await new Promise((r) => setTimeout(r, 25));
        return terminalSecrets.prove(await t.lanes.proveCall(call));
      },
      run: async (call) => {
        ran.push(call);
        return { text: call.id };
      },
    });
    link.start();
    const ws = FakeWebSocket.last!;
    const hubNonce = randomHex();
    await ws.deliver({ type: 'hello', v: PROTOCOL_VERSION, nonce: hubNonce });
    const auth = ws.sent.find((m) => m.type === 'auth')!;
    await ws.deliver({ type: 'ready', proof: await makeProof(token, 'hub', hubNonce, auth.nonce as string) });
    const wire = async (id: string, args: Record<string, unknown>, session = S1) => {
      const proof = (await proveLaneCall(key, session, 'click', args))!;
      return { type: 'call', id, name: 'click', args: { forged: id }, session, ...proof };
    };
    const first = await wire('first', { ref: 1 });
    slow.add('first');
    await ws.deliver(first);
    // A hub replays the same signed call at once, and sends an unsigned one behind them.
    await ws.deliver({ ...first, id: 'replay' });
    await ws.deliver({ type: 'call', id: 'bare', name: 'click', args: { ref: 666 }, session: S1 });
    await ws.deliver(await wire('last', { ref: 2 }));
    await vi.waitFor(() => expect(ran).toHaveLength(4));
    expect(ran.map((c) => c.id)).toEqual(['first', 'replay', 'bare', 'last']);
    expect(ran.map((c) => c.laneProven === true)).toEqual([true, false, false, true]);
    expect(ran[0].args).toEqual({ ref: 1 });
    expect(ran[3].args).toEqual({ ref: 2 });
    expect(ran.every((c) => c.callProof === undefined)).toBe(true);
    link.stop();
  });

  it('a call with a lane signature and a terminal MAC that fails keeps what the lane proved', async () => {
    const t = setup();
    const key = await newSessionKey();
    await t.prove(S1, key);
    const call = { ...(await t.signed(S1, key, { ref: 4 })), sessionId: 'TERMINALAAAAAAAAAAAAAAAAAA' };
    const withMac = { ...call, callProof: { ...call.callProof!, proof: 'b'.repeat(64) } };
    const out = await terminalSecrets.prove(await t.lanes.proveCall(withMac));
    expect(out.laneProven).toBe(true);
    expect(out.provenSessionId).toBeUndefined();
    expect(out.callProof).toBeUndefined();
  });
});
