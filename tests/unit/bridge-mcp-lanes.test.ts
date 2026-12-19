import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newSessionKey, verifySessionAnswer, type SessionKey } from '../../mcp-bridge/src/protocol';
import { CHALLENGE_TTL_MS, ChallengeBook } from '../../src/lib/bridge/challenges';
import { MAX_MCP_LANES, McpLanes, PROOF_WAIT_MS, type LaneResult, type SessionLifecycle } from '../../src/lib/bridge/mcp-lanes';
import type { Lane } from '../../src/lib/lane';
import type { DelegateManager } from '../../src/lib/delegate';
import { BRIDGE_GRACE_MS } from '../../src/lib/delegate/limits';
import { LaneStore } from '../../src/lib/lane';

// Hub session ids: 12 hex characters, a new one for every connection.
const S1 = 'a1a1a1a1a1a1';
const S2 = 'b2b2b2b2b2b2';
const S3 = 'c3c3c3c3c3c3';
const S4 = 'd4d4d4d4d4d4';

/** The lane of a call that got one. */
function laneOfResult(r: LaneResult): Lane {
  if (!r.ok) throw new Error(`no lane: ${r.reason}`);
  return r.lane;
}

// The delegate run manager is what the lanes tell about drops, returns and ends.
const asLifecycle = (m: DelegateManager): SessionLifecycle => m;
void asLifecycle;

function setup() {
  const store = new LaneStore();
  const challenges: { session: string; nonce: string }[] = [];
  const life = { dropped: [] as string[], returned: [] as string[], ended: [] as string[] };
  const ended: [string, number[]][] = [];
  const returned: string[] = [];
  const superseded: string[] = [];
  const lanes = new McpLanes({
    store,
    challenge: (session, nonce) => challenges.push({ session, nonce }),
    lifecycle: {
      bridgeDropped: (o) => life.dropped.push(o),
      bridgeReturned: (o) => life.returned.push(o),
      endSession: (o) => life.ended.push(o),
    },
    onEnded: (lane, tabs) => ended.push([lane, [...tabs]]),
    onReturned: (lane) => returned.push(lane),
    onSuperseded: (session) => superseded.push(session),
  });
  const challengeOf = (session: string) => challenges.filter((c) => c.session === session).at(-1)!;
  /** The process holding `key` answers the session's latest challenge, as the bridge does. */
  const prove = async (session: string, key: SessionKey) => {
    const { nonce } = challengeOf(session);
    return lanes.answer(session, nonce, await key.sign(nonce, session));
  };
  /** A connection that registers and proves its key, then makes its first call. */
  const connect = async (session: string, key: SessionKey, client = 'claude-code') => {
    lanes.register(session, key.publicKey);
    expect(await prove(session, key)).toBe(true);
    return laneOfResult(await lanes.laneFor(session, client));
  };
  /** A call from a session that never registered a key. */
  const unkeyed = async (session: string, client = 'claude-code') => laneOfResult(await lanes.laneFor(session, client));
  return { superseded, unkeyed, store, lanes, challenges, life, ended, returned, challengeOf, prove, connect };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('the proof check', () => {
  it('accepts a challenge once, for its session, while it is fresh', () => {
    const book = new ChallengeBook(() => Date.now());
    const a = book.issue(S1);
    expect(book.take(S2, a)).toBe(false);
    expect(book.take(S1, a)).toBe(true);
    expect(book.take(S1, a)).toBe(false);
    const b = book.issue(S1);
    book.issue(S1);
    expect(book.take(S1, b)).toBe(false);
    const late = book.issue(S2);
    vi.advanceTimersByTime(CHALLENGE_TTL_MS + 1);
    expect(book.take(S2, late)).toBe(false);
  });

  it('a wrong answer spends the challenge', () => {
    const book = new ChallengeBook(() => Date.now());
    const nonce = book.issue(S1);
    expect(book.take(S1, 'ffff0000ffff0000')).toBe(false);
    expect(book.take(S1, nonce)).toBe(false);
  });

  it('a signature verifies only for its key, challenge and session', async () => {
    const key = await newSessionKey();
    const other = await newSessionKey();
    const nonce = 'ab'.repeat(16);
    const signature = await key.sign(nonce, S1);
    expect(await verifySessionAnswer(key.publicKey, nonce, S1, signature)).toBe(true);
    expect(await verifySessionAnswer(other.publicKey, nonce, S1, signature)).toBe(false);
    expect(await verifySessionAnswer(key.publicKey, nonce, S2, signature)).toBe(false);
    expect(await verifySessionAnswer(key.publicKey, 'cd'.repeat(16), S1, signature)).toBe(false);
    expect(await verifySessionAnswer(key.publicKey, nonce, S1, 'zz')).toBe(false);
    expect(await verifySessionAnswer('04' + '00'.repeat(64), nonce, S1, signature)).toBe(false);
  });

  it('the panel challenges each registration once and accepts one valid answer', async () => {
    const { lanes, challenges, challengeOf } = setup();
    const key = await newSessionKey();
    lanes.register(S1, key.publicKey);
    lanes.register(S1, (await newSessionKey()).publicKey);
    lanes.register(S2, 'not-a-key');
    expect(challenges).toEqual([{ session: S1, nonce: expect.stringMatching(/^[0-9a-f]{32}$/) }]);
    const { nonce } = challengeOf(S1);
    const signature = await key.sign(nonce, S1);
    expect(await lanes.answer(S1, nonce, signature)).toBe(true);
    // Replayed: the challenge is used.
    expect(await lanes.answer(S1, nonce, signature)).toBe(false);
  });

  it('refuses an answer signed for another session, by another key, or after the challenge expired', async () => {
    const { lanes, challengeOf, prove } = setup();
    const key = await newSessionKey();
    lanes.register(S1, key.publicKey);
    const c1 = challengeOf(S1);
    expect(await lanes.answer(S1, c1.nonce, await key.sign(c1.nonce, S2))).toBe(false);

    lanes.register(S2, key.publicKey);
    expect(await prove(S2, await newSessionKey())).toBe(false);

    lanes.register(S3, key.publicKey);
    vi.advanceTimersByTime(CHALLENGE_TTL_MS + 1);
    expect(await prove(S3, key)).toBe(false);
  });
});

describe('lanes across a dropped connection', () => {
  it('keeps the lane during the grace time and gives it back, tabs and all, to a proven return', async () => {
    const { store, lanes, life, returned, connect } = setup();
    const key = await newSessionKey();
    const lane = await connect(S1, key);
    store.claim(lane.id, 5);
    lanes.drop(S1);
    expect(life.dropped).toEqual([lane.id]);
    expect(store.get(lane.id)?.done).toBe(false);
    expect(store.ownerOf(5)).toBe(lane.id);

    vi.advanceTimersByTime(BRIDGE_GRACE_MS / 2);
    const back = await connect(S2, key);
    expect(back.id).toBe(lane.id);
    expect(lanes.laneOf(S2)).toBe(lane.id);
    expect(life.returned).toEqual([lane.id]);
    expect(returned).toEqual([lane.id]);
    expect(store.resolve(lane.id, 'T1')).toBe(5);

    // The grace timer of the drop was cancelled by the return.
    vi.advanceTimersByTime(BRIDGE_GRACE_MS);
    expect(store.get(lane.id)?.done).toBe(false);
    expect(life.ended).toEqual([]);
  });

  it('a proven return on a new connection, before the hub dropped the old one, stops the old connection’s calls', async () => {
    const { lanes, connect, superseded, returned } = setup();
    const key = await newSessionKey();
    const lane = await connect(S1, key);
    // No drop: the old connection is still open when the same process proves itself again.
    const back = await connect(S2, key);
    expect(back.id).toBe(lane.id);
    expect(superseded).toEqual([S1]);
    expect(returned).toEqual([lane.id]);
    expect(lanes.laneOf(S1)).toBeUndefined();
    expect(await lanes.laneFor(S1, 'claude-code')).toEqual({ ok: false, reason: 'gone' });
  });

  it('a proven return that supersedes an open connection also ends that session’s unproven lane', async () => {
    const { lanes, store, connect } = setup();
    const key = await newSessionKey();
    const proven = await connect(S1, key);
    const found = await lanes.laneFor(S1, 'claude-code', undefined, { unproven: true });
    const unproven = laneOfResult(found);
    expect(unproven.id).not.toBe(proven.id);
    await connect(S2, key);
    expect(store.get(unproven.id)?.done).toBe(true);
    expect(store.get(proven.id)?.done).toBe(false);
  });

  it('a return after the hub dropped the old connection supersedes nothing', async () => {
    const { lanes, connect, superseded } = setup();
    const key = await newSessionKey();
    await connect(S1, key);
    lanes.drop(S1);
    await connect(S2, key);
    expect(superseded).toEqual([]);
  });

  it('a call made while the proof is under way waits for it and lands in the returning lane', async () => {
    const { lanes, connect, prove } = setup();
    const key = await newSessionKey();
    const lane = await connect(S1, key);
    lanes.drop(S1);
    lanes.register(S2, key.publicKey);
    const call = lanes.laneFor(S2, 'claude-code');
    expect(await prove(S2, key)).toBe(true);
    expect(laneOfResult(await call).id).toBe(lane.id);
  });

  it('a call waits for a proof only a few seconds, then gets a new lane, and a late proof cannot move it back', async () => {
    const { lanes, connect, prove, returned } = setup();
    const key = await newSessionKey();
    const lane = await connect(S1, key);
    lanes.drop(S1);
    lanes.register(S2, key.publicKey);
    let done = false;
    const call = lanes.laneFor(S2, 'claude-code').then((r) => ((done = true), r));
    await vi.advanceTimersByTimeAsync(PROOF_WAIT_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const got = laneOfResult(await call);
    expect(got.id).not.toBe(lane.id);
    expect(PROOF_WAIT_MS).toBeLessThan(CHALLENGE_TTL_MS);
    // The proof arriving now is refused: the session already works in its new lane.
    expect(await prove(S2, key)).toBe(false);
    expect(lanes.laneOf(S2)).toBe(got.id);
    expect(returned).toEqual([]);
  });

  it('a cancelled call stops waiting for the proof at once, and the proof can still come', async () => {
    const { lanes, connect, prove } = setup();
    const key = await newSessionKey();
    const lane = await connect(S1, key);
    lanes.drop(S1);
    lanes.register(S2, key.publicKey);
    const stop = new AbortController();
    const call = lanes.laneFor(S2, 'claude-code', stop.signal);
    stop.abort();
    expect(await call).toEqual({ ok: false, reason: 'cancelled' });
    expect(await lanes.laneFor(S2, 'claude-code', stop.signal)).toEqual({ ok: false, reason: 'cancelled' });
    expect(await prove(S2, key)).toBe(true);
    expect(laneOfResult(await lanes.laneFor(S2, 'claude-code')).id).toBe(lane.id);
  });

  it('a session waiting for its proof holds up only its own calls', async () => {
    const { lanes, unkeyed } = setup();
    lanes.register(S1, (await newSessionKey()).publicKey);
    const stuck = lanes.laneFor(S1, 'claude-code');
    let stuckDone = false;
    void stuck.then(() => (stuckDone = true));
    const other = await unkeyed(S2, 'codex-mcp-client');
    expect(other.name).toBe('Codex ①');
    expect(stuckDone).toBe(false);
    await vi.advanceTimersByTimeAsync(PROOF_WAIT_MS);
    expect((await stuck).ok).toBe(true);
  });

  it('a new process, a wrong key, a failed proof and an old client without a key each get a new lane', async () => {
    const { store, lanes, connect, prove } = setup();
    const key = await newSessionKey();
    const lane = await connect(S1, key, 'codex-mcp-client');
    store.claim(lane.id, 7);
    lanes.drop(S1);

    // A new process with the same client name: its own key.
    const fresh = await connect(S2, await newSessionKey(), 'codex-mcp-client');
    expect(fresh.id).not.toBe(lane.id);
    expect(fresh.name).toBe('Codex ②');
    // Someone who saw the public key but does not hold the private one.
    lanes.register(S3, key.publicKey);
    expect(await prove(S3, await newSessionKey())).toBe(false);
    const impostor = laneOfResult(await lanes.laneFor(S3, 'codex-mcp-client'));
    // An old client that never registers.
    const old = laneOfResult(await lanes.laneFor(S4, 'codex-mcp-client'));
    for (const l of [impostor, old]) expect(l.id).not.toBe(lane.id);
    expect(new Set([fresh.id, impostor.id, old.id]).size).toBe(3);
    expect(store.ownerOf(7)).toBe(lane.id);
    for (const l of [fresh, impostor, old]) expect(store.tabsOf(l.id)).toEqual([]);
  });

  it('a lane that was never proven cannot be taken back, even with a key', async () => {
    const { lanes, returned, connect, unkeyed } = setup();
    const old = await unkeyed(S1);
    lanes.drop(S1);
    const again = await connect(S2, await newSessionKey());
    expect(again.id).not.toBe(old.id);
    expect(returned).toEqual([]);
  });

  it('a session the hub dropped or ended never speaks again on this connection', async () => {
    const { lanes, connect } = setup();
    const key = await newSessionKey();
    await connect(S1, key);
    lanes.drop(S1);
    expect(await lanes.laneFor(S1, 'claude-code')).toEqual({ ok: false, reason: 'gone' });
    lanes.register(S1, key.publicKey);
    expect(lanes.laneOf(S1)).toBeUndefined();
  });

  it('after the panel lost the hub, the same hub may name the sessions again and they come back', async () => {
    const { lanes, connect } = setup();
    const a = await newSessionKey();
    const b = await newSessionKey();
    const first = await connect(S1, a);
    const second = await connect(S2, b, 'codex-mcp-client');
    lanes.disconnect();
    expect(lanes.laneOf(S1)).toBeUndefined();
    expect((await connect(S1, a)).id).toBe(first.id);
    expect((await connect(S2, b, 'codex-mcp-client')).id).toBe(second.id);
  });
});

describe('cleanup', () => {
  it('an explicit end cleans up at once: tabs released, delegate runs ended', async () => {
    const { store, lanes, life, ended, connect } = setup();
    const lane = await connect(S1, await newSessionKey());
    store.claim(lane.id, 3);
    lanes.end(S1);
    expect(ended).toEqual([[lane.id, [3]]]);
    expect(life.ended).toEqual([lane.id]);
    expect(life.dropped).toEqual([]);
    expect(store.get(lane.id)?.done).toBe(true);
    expect(store.ownerOf(3)).toBeUndefined();
  });

  it('a dropped lane nobody proves back ends when the grace time is over', async () => {
    const { store, lanes, life, ended, connect } = setup();
    const lane = await connect(S1, await newSessionKey());
    store.claim(lane.id, 3);
    lanes.drop(S1);
    vi.advanceTimersByTime(BRIDGE_GRACE_MS - 1);
    expect(ended).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(ended).toEqual([[lane.id, [3]]]);
    expect(life).toEqual({ dropped: [lane.id], returned: [], ended: [lane.id] });
    expect(store.ownerOf(3)).toBeUndefined();
  });

  it('a dropped lane with no proven key ends at once: nothing could take it back', async () => {
    const { store, lanes, life, ended, unkeyed } = setup();
    const lane = await unkeyed(S1);
    store.claim(lane.id, 4);
    lanes.drop(S1);
    expect(ended).toEqual([[lane.id, [4]]]);
    expect(life).toEqual({ dropped: [], returned: [], ended: [lane.id] });
    expect(store.ownerOf(4)).toBeUndefined();
  });

  it('a failed proof gives an unkeyed lane, which also ends at once on a drop', async () => {
    const { lanes, ended, prove } = setup();
    lanes.register(S1, (await newSessionKey()).publicKey);
    expect(await prove(S1, await newSessionKey())).toBe(false);
    const lane = laneOfResult(await lanes.laneFor(S1, 'claude-code'));
    lanes.drop(S1);
    expect(ended.map(([l]) => l)).toEqual([lane.id]);
  });

  it(`at most ${MAX_MCP_LANES} MCP sessions have lanes; the next first call is refused until one ends`, async () => {
    const { lanes, connect, unkeyed } = setup();
    const ids = Array.from({ length: MAX_MCP_LANES + 1 }, (_, i) => (0x100000000000 + i).toString(16));
    const kept = await connect(ids[0], await newSessionKey());
    for (const id of ids.slice(1, MAX_MCP_LANES)) await unkeyed(id);
    const over = ids[MAX_MCP_LANES];
    expect(await lanes.laneFor(over, 'claude-code')).toEqual({ ok: false, reason: 'full' });
    // A lane waiting for its return counts too.
    lanes.drop(ids[0]);
    expect(await lanes.laneFor(over, 'claude-code')).toEqual({ ok: false, reason: 'full' });
    // A session that already has its lane goes on working.
    expect(laneOfResult(await lanes.laneFor(ids[1], 'claude-code')).id).toBe(lanes.laneOf(ids[1]));
    lanes.end(ids[1]);
    expect((await lanes.laneFor(over, 'claude-code')).ok).toBe(true);
    expect(kept.id).toBeTruthy();
  });

  it('a connect, call, drop loop leaves nothing behind', async () => {
    const { store, lanes, unkeyed } = setup();
    for (let i = 0; i < 3 * MAX_MCP_LANES; i++) {
      const session = (0x200000000000 + i).toString(16);
      await unkeyed(session);
      lanes.drop(session);
    }
    expect(store.list({ live: true })).toEqual([]);
  });

  it('turning the link off ends every lane, also those waiting for a return', async () => {
    const { lanes, ended, connect } = setup();
    const a = await connect(S1, await newSessionKey());
    const b = await connect(S2, await newSessionKey());
    lanes.drop(S2);
    lanes.endAll();
    expect(ended.map(([l]) => l).sort()).toEqual([a.id, b.id].sort());
  });
});
