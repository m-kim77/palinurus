import { describe, expect, it } from 'vitest';
import { makeCallProof, randomHex } from '../../mcp-bridge/src/protocol';
import type { BridgeCall } from '../../src/lib/bridge/link';
import { verifyTerminalClaim } from '../../src/lib/bridge/terminal-binding';
import { CALL_PROOF_WINDOW_MS, TerminalSecrets } from '../../src/lib/bridge/terminal-secrets';

// Terminal session ids (the helper makes 26 base32 characters).
const TA = 'TERMINALAAAAAAAAAAAAAAAAAA';
const TB = 'TERMINALBBBBBBBBBBBBBBBBBB';
const SECRET_A = randomHex(32);
const SECRET_B = randomHex(32);
const OWN = [TA, TB];
const NOW = 1_766_000_000_000;
// The hub session the calls come in on (what the lane proof signs).
const SESSION = 'a1a1a1a1a1a1';
const OTHER_SESSION = 'b2b2b2b2b2b2';

const stampAt = (ms: number) => `${ms}.${randomHex(16)}`;

function secrets() {
  const s = new TerminalSecrets();
  s.set(TA, SECRET_A);
  s.set(TB, SECRET_B);
  return s;
}

/** A call as the link hands it over: its claimed session id and the proof its MCP server made. */
async function callOf(secret: string, id: string, over: Partial<{ stamp: string; name: string; argsText: string; forged: Record<string, unknown> }> = {}): Promise<BridgeCall> {
  const stamp = over.stamp ?? stampAt(Date.now());
  const name = over.name ?? 'click';
  const argsText = over.argsText ?? '{"ref":4}';
  return {
    id: 'c1',
    name: 'click',
    args: over.forged ?? { ref: 4 },
    session: 'a1a1a1a1a1a1',
    sessionId: id,
    callProof: { stamp, argsText, proof: await makeCallProof(secret, SESSION, id, stamp, name, argsText) },
  };
}

describe('TerminalSecrets.verifyCall', () => {
  it('accepts a proof made with the session’s secret for exactly this stamp, tool and arguments, once', async () => {
    const s = secrets();
    const stamp = stampAt(NOW);
    const proof = await makeCallProof(SECRET_A, SESSION, TA, stamp, 'click', '{"ref":4}');
    const call = { session: SESSION, terminalId: TA, stamp, name: 'click', argsText: '{"ref":4}', proof };
    expect(await s.verifyCall({ ...call, name: 'type' }, NOW)).toBe(false);
    expect(await s.verifyCall({ ...call, argsText: '{"ref":5}' }, NOW)).toBe(false);
    expect(await s.verifyCall({ ...call, terminalId: TB }, NOW)).toBe(false);
    // The proof is for the hub session it was made on: the same proof on another session fails.
    expect(await s.verifyCall({ ...call, session: OTHER_SESSION }, NOW)).toBe(false);
    // The failed tries did not burn the real call's stamp.
    expect(await s.verifyCall(call, NOW)).toBe(true);
    // The same call again is a replay.
    expect(await s.verifyCall(call, NOW)).toBe(false);
  });

  it('refuses another session’s secret, a wrong proof and a malformed one', async () => {
    const s = secrets();
    const stamp = stampAt(NOW);
    const base = { session: SESSION, terminalId: TA, stamp, name: 'click', argsText: '{}' };
    expect(await s.verifyCall({ ...base, proof: await makeCallProof(SECRET_B, SESSION, TA, stamp, 'click', '{}') }, NOW)).toBe(false);
    expect(await s.verifyCall({ ...base, proof: 'f'.repeat(64) }, NOW)).toBe(false);
    expect(await s.verifyCall({ ...base, proof: 'not a proof' }, NOW)).toBe(false);
    expect(await s.verifyCall({ ...base, name: 'click\n{}', proof: await makeCallProof(SECRET_A, SESSION, TA, stamp, 'click\n{}', '') }, NOW)).toBe(false);
  });

  it('refuses a stamp that is old or from the future, and forgets a stamp once it is outside the window', async () => {
    const s = secrets();
    const make = async (ms: number) => {
      const stamp = stampAt(ms);
      return { session: SESSION, terminalId: TA, stamp, name: 'click', argsText: '{}', proof: await makeCallProof(SECRET_A, SESSION, TA, stamp, 'click', '{}') };
    };
    expect(await s.verifyCall(await make(NOW - CALL_PROOF_WINDOW_MS - 1), NOW)).toBe(false);
    expect(await s.verifyCall(await make(NOW + CALL_PROOF_WINDOW_MS + 1), NOW)).toBe(false);
    const edge = await make(NOW - CALL_PROOF_WINDOW_MS);
    expect(await s.verifyCall(edge, NOW)).toBe(true);
    // Later the stamp is outside the window, so it is refused by age, not remembered forever.
    expect(await s.verifyCall(edge, NOW + 1)).toBe(false);
  });

  it('knows nothing of a session it did not start, and drops a session’s secret when it ends', async () => {
    const s = new TerminalSecrets();
    const stamp = stampAt(NOW);
    const call = { session: SESSION, terminalId: TA, stamp, name: 'click', argsText: '{}', proof: await makeCallProof(SECRET_A, SESSION, TA, stamp, 'click', '{}') };
    expect(await s.verifyCall(call, NOW)).toBe(false);
    s.set(TA, SECRET_A);
    s.set(TB, SECRET_B);
    const stamp2 = stampAt(NOW);
    const second = { ...call, stamp: stamp2, proof: await makeCallProof(SECRET_A, SESSION, TA, stamp2, 'click', '{}') };
    s.forget(TA);
    expect(s.has(TA)).toBe(false);
    expect(await s.verifyCall(second, NOW)).toBe(false);
    s.retain([]);
    expect(s.has(TB)).toBe(false);
  });

  it('ignores a malformed secret', () => {
    const s = new TerminalSecrets();
    s.set(TA, 'short');
    s.set(TA, undefined);
    expect(s.has(TA)).toBe(false);
  });
});

describe('TerminalSecrets.prove: a hostile hub cannot have a call count as another terminal session', () => {
  it('a proven call names its terminal session and runs with the proven arguments, whatever the hub passed as args', async () => {
    const s = secrets();
    const proved = await s.prove(await callOf(SECRET_A, TA, { forged: { ref: 999 } }));
    expect(proved.provenSessionId).toBe(TA);
    expect(proved.args).toEqual({ ref: 4 });
    expect(proved.callProof).toBeUndefined();
    expect(verifyTerminalClaim(proved.provenSessionId, TA, OWN)).toEqual({ sessionId: TA, confirmId: TA });
  });

  it('the hub renames the session on a genuine call of B: the proof is for B, so the call claims nothing', async () => {
    const s = secrets();
    // B's genuine call, relabelled by the hub as terminal session A (what a hostile hub would try).
    const call = { ...(await callOf(SECRET_B, TB)), sessionId: TA };
    const proved = await s.prove(call);
    expect(proved.provenSessionId).toBeUndefined();
    const v = verifyTerminalClaim(proved.provenSessionId, TA, OWN);
    expect(v.sessionId).toBeUndefined();
    expect(v.refused).toBeTruthy();
  });

  it('the hub replays a genuine call from a hub session of its own: no claim, and the old /1 proof does not verify', async () => {
    const s = secrets();
    const genuine = await callOf(SECRET_A, TA);
    expect((await s.prove({ ...genuine, session: OTHER_SESSION })).provenSessionId).toBeUndefined();
    const stamp = stampAt(Date.now());
    const data = new TextEncoder().encode(`palinurus-call/1\n${TA}\n${stamp}\nclick\n{"ref":4}`);
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(SECRET_A), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const old = Array.from(new Uint8Array(await crypto.subtle.sign('HMAC', key, data)), (b) => b.toString(16).padStart(2, '0')).join('');
    expect((await s.prove({ ...genuine, callProof: { stamp, argsText: '{"ref":4}', proof: old } })).provenSessionId).toBeUndefined();
    // The call on its own session still proves.
    expect((await s.prove(genuine)).provenSessionId).toBe(TA);
  });

  it('the hub moves a genuine proof to other arguments or another tool: no claim', async () => {
    const s = secrets();
    const genuine = await callOf(SECRET_A, TA);
    expect((await s.prove({ ...genuine, callProof: { ...genuine.callProof!, argsText: '{"ref":5}' } })).provenSessionId).toBeUndefined();
    expect((await s.prove({ ...genuine, name: 'type' })).provenSessionId).toBeUndefined();
  });

  it('the hub replays a genuine call: the second one claims nothing', async () => {
    const s = secrets();
    const genuine = await callOf(SECRET_A, TA, { stamp: stampAt(Date.now()) });
    expect((await s.prove(genuine)).provenSessionId).toBe(TA);
    expect((await s.prove(genuine)).provenSessionId).toBeUndefined();
  });

  it('a call with no proof (an older MCP server) or a proof that names no secret counts as no claim', async () => {
    const s = secrets();
    const bare = { ...(await callOf(SECRET_A, TA)), callProof: undefined };
    const proved = await s.prove(bare);
    expect(proved.provenSessionId).toBeUndefined();
    expect(verifyTerminalClaim(proved.provenSessionId, TA, OWN).refused).toBeTruthy();
    const unknown = new TerminalSecrets();
    expect((await unknown.prove(await callOf(SECRET_A, TA, { stamp: stampAt(Date.now()) }))).provenSessionId).toBeUndefined();
  });

  it('proven arguments that are not an object count as no claim', async () => {
    const s = secrets();
    for (const argsText of ['[1]', 'null', '"x"', '{bad']) {
      const proved = await s.prove(await callOf(SECRET_A, TA, { argsText, stamp: stampAt(Date.now()) }));
      expect(proved.provenSessionId).toBeUndefined();
    }
  });
});
