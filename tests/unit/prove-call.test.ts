import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeCallProof, newSessionKey, proveLaneCall, randomHex, type SessionKey } from '../../mcp-bridge/src/protocol';
import { StampBook } from '../../src/lib/bridge/call-stamps';
import type { BridgeCall } from '../../src/lib/bridge/link';
import { McpLanes, scopeOf } from '../../src/lib/bridge/mcp-lanes';
import { proveBridgeCall } from '../../src/lib/bridge/prove-call';
import { TerminalSecrets } from '../../src/lib/bridge/terminal-secrets';
import { LaneStore } from '../../src/lib/lane';

// One genuine call is one run (§3.4): the terminal proof and the lane proof share a stamp book, the
// terminal claim needs the lane proof when the session has a key, and a keyless session is never trusted.

const S1 = 'a1a1a1a1a1a1';
const TERM = 'TERMINALAAAAAAAAAAAAAAAAAA';
const SECRET = randomHex(32);

beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }));
afterEach(() => vi.useRealTimers());

function setup(requireKeys = true) {
  const stamps = new StampBook();
  const store = new LaneStore();
  const challenges: { session: string; nonce: string }[] = [];
  const lanes = new McpLanes({ store, challenge: (session, nonce) => challenges.push({ session, nonce }), stamps, requireKeys });
  const secrets = new TerminalSecrets(stamps);
  secrets.set(TERM, SECRET);
  const prove = async (session: string, key: SessionKey) => {
    lanes.register(session, key.publicKey);
    const { nonce } = challenges.filter((c) => c.session === session).at(-1)!;
    expect(await lanes.answer(session, nonce, await key.sign(nonce, session))).toBe(true);
  };
  return { lanes, secrets, prove, store };
}

/** A genuine call of a proven session, with both proofs; `strip` removes one, as a hostile hub may. */
async function genuine(key: SessionKey | undefined, strip: 'none' | 'tproof' | 'lproof' = 'none', id = 'c1'): Promise<BridgeCall> {
  const args = { ref: 4 };
  const lane = key ? (await proveLaneCall(key, S1, 'click', args, Date.now()))! : undefined;
  const stamp = lane?.tcall ?? `${Date.now()}.${randomHex(16)}`;
  const argsText = lane?.targs ?? JSON.stringify(args);
  return {
    id,
    name: 'click',
    args,
    session: S1,
    sessionId: TERM,
    callProof: {
      stamp,
      argsText,
      ...(strip === 'tproof' ? {} : { proof: await makeCallProof(SECRET, S1, TERM, stamp, 'click', argsText) }),
      ...(strip === 'lproof' || !lane ? {} : { laneProof: lane.lproof }),
    },
  };
}

describe('proveBridgeCall: a call proven both ways', () => {
  it('is the session’s own call with its terminal claim', async () => {
    const t = setup();
    const key = await newSessionKey();
    await t.prove(S1, key);
    const out = await proveBridgeCall(t.lanes, t.secrets, await genuine(key));
    expect(out.laneProven).toBe(true);
    expect(out.provenSessionId).toBe(TERM);
    expect(out.refused).toBeUndefined();
  });
});

describe('proveBridgeCall: one genuine call cannot run twice with privileges', () => {
  it('the same signed call sent twice with different proofs stripped is spent once', async () => {
    const t = setup();
    const key = await newSessionKey();
    await t.prove(S1, key);
    const full = await genuine(key);
    const copy1: BridgeCall = { ...full, callProof: { ...full.callProof!, proof: undefined } };
    const copy2: BridgeCall = { ...full, id: 'c2', callProof: { ...full.callProof!, laneProof: undefined } };
    const one = await proveBridgeCall(t.lanes, t.secrets, copy1);
    const two = await proveBridgeCall(t.lanes, t.secrets, copy2);
    expect(one.laneProven).toBe(true);
    expect(two.laneProven).toBeUndefined();
    expect(two.provenSessionId).toBeUndefined();
    expect(scopeOf(two).unproven).toBe(true);
  });

  it('a terminal proof alone on a session with a lane key carries no terminal claim', async () => {
    const t = setup();
    const key = await newSessionKey();
    await t.prove(S1, key);
    const out = await proveBridgeCall(t.lanes, t.secrets, await genuine(key, 'lproof'));
    expect(out.provenSessionId).toBeUndefined();
    expect(out.laneProven).toBeUndefined();
    expect(out.refused).toBeUndefined();
  });
});

describe('proveBridgeCall: a session without a key', () => {
  it('a valid terminal proof on a keyless session is refused: the key was suppressed', async () => {
    const t = setup();
    const out = await proveBridgeCall(t.lanes, t.secrets, await genuine(undefined));
    expect(out.provenSessionId).toBeUndefined();
    expect(out.refused).toMatch(/key/i);
  });

  it('is an unproven call: a keyless session works in its unproven lane, never one with grants', async () => {
    const t = setup();
    const call: BridgeCall = { id: 'u1', name: 'click', args: { ref: 1 }, session: S1 };
    const out = await proveBridgeCall(t.lanes, t.secrets, call);
    const found = await t.lanes.laneFor(S1, 'claude-code', undefined, scopeOf(out));
    if (!found.ok) throw new Error(found.reason);
    expect(t.store.savedInfoLocked(found.lane.id)).toBe(true);
    // The proven slot was never made, so the unproven lane is the only one.
    expect(t.lanes.laneOf(S1)).toBeUndefined();
  });

  it('keeps the old behaviour when the panel did not announce session proofs', async () => {
    const t = setup(false);
    const out = await proveBridgeCall(t.lanes, t.secrets, await genuine(undefined));
    expect(out.provenSessionId).toBe(TERM);
    expect(out.refused).toBeUndefined();
  });
});
