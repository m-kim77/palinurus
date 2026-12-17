import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTerminalProof, newSessionKey, randomHex, type SessionKey } from '../../mcp-bridge/src/protocol';
import { McpLanes } from '../../src/lib/bridge/mcp-lanes';
import { verifyTerminalClaim } from '../../src/lib/bridge/terminal-binding';
import { TerminalSecrets } from '../../src/lib/bridge/terminal-secrets';
import { LaneStore } from '../../src/lib/lane';

// Hub session ids and terminal session ids (the helper makes 26 base32 characters).
const S1 = 'a1a1a1a1a1a1';
const S2 = 'b2b2b2b2b2b2';
const TA = 'TERMINALAAAAAAAAAAAAAAAAAA';
const TB = 'TERMINALBBBBBBBBBBBBBBBBBB';
const SECRET_A = randomHex(32);
const SECRET_B = randomHex(32);
const OWN = [TA, TB];

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('TerminalSecrets', () => {
  it('accepts a proof made with the session’s secret for exactly this challenge and connection', async () => {
    const secrets = new TerminalSecrets();
    secrets.set(TA, SECRET_A);
    const nonce = randomHex();
    const proof = await makeTerminalProof(SECRET_A, nonce, S1, TA);
    expect(await secrets.verify(TA, nonce, S1, proof)).toBe(true);
    // Another connection (a replay for another lane), another challenge, another session id.
    expect(await secrets.verify(TA, nonce, S2, proof)).toBe(false);
    expect(await secrets.verify(TA, randomHex(), S1, proof)).toBe(false);
    expect(await secrets.verify(TB, nonce, S1, proof)).toBe(false);
  });

  it('refuses another session’s secret, a wrong proof and a malformed one', async () => {
    const secrets = new TerminalSecrets();
    secrets.set(TA, SECRET_A);
    secrets.set(TB, SECRET_B);
    const nonce = randomHex();
    expect(await secrets.verify(TA, nonce, S1, await makeTerminalProof(SECRET_B, nonce, S1, TA))).toBe(false);
    expect(await secrets.verify(TA, nonce, S1, 'f'.repeat(64))).toBe(false);
    expect(await secrets.verify(TA, nonce, S1, 'not a proof')).toBe(false);
  });

  it('knows nothing of a session it did not start, and drops a session’s secret when it ends', async () => {
    const secrets = new TerminalSecrets();
    const nonce = randomHex();
    const proof = await makeTerminalProof(SECRET_A, nonce, S1, TA);
    expect(await secrets.verify(TA, nonce, S1, proof)).toBe(false);
    secrets.set(TA, SECRET_A);
    secrets.set(TB, SECRET_B);
    expect(await secrets.verify(TA, nonce, S1, proof)).toBe(true);
    secrets.forget(TA);
    expect(secrets.has(TA)).toBe(false);
    expect(await secrets.verify(TA, nonce, S1, proof)).toBe(false);
    secrets.retain([]);
    expect(secrets.has(TB)).toBe(false);
  });

  it('ignores a malformed secret', () => {
    const secrets = new TerminalSecrets();
    secrets.set(TA, 'short');
    secrets.set(TA, undefined);
    expect(secrets.has(TA)).toBe(false);
  });
});

describe('McpLanes: a terminal claim is proven per connection', () => {
  function setup() {
    const challenges: { session: string; nonce: string }[] = [];
    const secrets = new TerminalSecrets();
    secrets.set(TA, SECRET_A);
    secrets.set(TB, SECRET_B);
    const lanes = new McpLanes({
      store: new LaneStore(),
      challenge: (session, nonce) => challenges.push({ session, nonce }),
      verifyTerminal: (id, nonce, session, proof) => secrets.verify(id, nonce, session, proof),
    });
    const nonceOf = (session: string) => challenges.filter((c) => c.session === session).at(-1)!.nonce;
    /** A process registers and answers its challenge; `terminal` is what it adds to the answer. */
    const connect = async (session: string, key: SessionKey, terminal?: (nonce: string) => Promise<{ id: string; proof: string }>) => {
      lanes.register(session, key.publicKey);
      const nonce = nonceOf(session);
      return lanes.answer(session, nonce, await key.sign(nonce, session), await terminal?.(nonce));
    };
    return { lanes, secrets, nonceOf, connect };
  }
  const claim = (secret: string, id: string, session: string) => async (nonce: string) => ({ id, proof: await makeTerminalProof(secret, nonce, session, id) });

  it('accepts a valid proof, and the call then counts as its terminal session', async () => {
    const { lanes, connect } = setup();
    expect(await connect(S1, await newSessionKey(), claim(SECRET_A, TA, S1))).toBe(true);
    const proven = await lanes.provenTerminal(S1);
    expect(proven).toBe(TA);
    expect(verifyTerminalClaim(proven, TA, OWN)).toEqual({ sessionId: TA, confirmId: TA });
  });

  it('refuses a wrong proof', async () => {
    const { lanes, connect } = setup();
    await connect(S1, await newSessionKey(), async () => ({ id: TA, proof: 'f'.repeat(64) }));
    expect(await lanes.provenTerminal(S1)).toBeUndefined();
  });

  it('refuses a proof made with another session’s secret: a sibling cannot take over', async () => {
    const { lanes, connect } = setup();
    // The spoofer holds B's secret and names A's id.
    await connect(S1, await newSessionKey(), claim(SECRET_B, TA, S1));
    const proven = await lanes.provenTerminal(S1);
    expect(proven).toBeUndefined();
    const v = verifyTerminalClaim(proven, TA, OWN);
    expect(v.sessionId).toBeUndefined();
    expect(v.refused).toBeTruthy();
  });

  it('refuses a proof replayed on another lane’s connection', async () => {
    const { lanes, connect, nonceOf } = setup();
    expect(await connect(S1, await newSessionKey(), claim(SECRET_A, TA, S1))).toBe(true);
    // Another connection answers its own challenge with S1's proof.
    const stolen = await makeTerminalProof(SECRET_A, nonceOf(S1), S1, TA);
    const keyB = await newSessionKey();
    await connect(S2, keyB, async () => ({ id: TA, proof: stolen }));
    expect(await lanes.provenTerminal(S2)).toBeUndefined();
    expect(await lanes.provenTerminal(S1)).toBe(TA);
  });

  it('counts an answer with no terminal proof (an older MCP server) as no claim', async () => {
    const { lanes, connect } = setup();
    expect(await connect(S1, await newSessionKey())).toBe(true);
    const proven = await lanes.provenTerminal(S1);
    expect(proven).toBeUndefined();
    expect(verifyTerminalClaim(proven, TA, OWN).refused).toBeTruthy();
  });

  it('counts a connection that never registered, or whose lane proof failed, as no claim', async () => {
    const { lanes, nonceOf } = setup();
    expect(await lanes.provenTerminal(S2)).toBeUndefined();
    const key = await newSessionKey();
    lanes.register(S1, key.publicKey);
    const nonce = nonceOf(S1);
    // The terminal proof is right, the signature is not.
    const ok = await lanes.answer(S1, nonce, 'ab'.repeat(64), await claim(SECRET_A, TA, S1)(nonce));
    expect(ok).toBe(false);
    expect(await lanes.provenTerminal(S1)).toBeUndefined();
  });

  it('checks again when the panel learns the secret after the answer, and stops when the session ends', async () => {
    const { lanes, secrets, connect } = setup();
    secrets.forget(TA);
    await connect(S1, await newSessionKey(), claim(SECRET_A, TA, S1));
    expect(await lanes.provenTerminal(S1)).toBeUndefined();
    secrets.set(TA, SECRET_A);
    expect(await lanes.provenTerminal(S1)).toBe(TA);
    // The terminal session ends: the panel forgets the secret and the lanes forget the proof.
    secrets.forget(TA);
    lanes.releaseTerminal(TA);
    expect(await lanes.provenTerminal(S1)).toBeUndefined();
  });

  it('keeps each connection’s claim apart', async () => {
    const { lanes, connect } = setup();
    await connect(S1, await newSessionKey(), claim(SECRET_A, TA, S1));
    await connect(S2, await newSessionKey(), claim(SECRET_B, TB, S2));
    expect(await lanes.provenTerminal(S1)).toBe(TA);
    expect(await lanes.provenTerminal(S2)).toBe(TB);
    expect(verifyTerminalClaim(await lanes.provenTerminal(S1), TB, OWN).refused).toBeTruthy();
  });

  it('proves nothing without a terminal checker', async () => {
    const lanes = new McpLanes({ store: new LaneStore(), challenge: () => undefined });
    const key = await newSessionKey();
    lanes.register(S1, key.publicKey);
    expect(await lanes.provenTerminal(S1)).toBeUndefined();
  });
});
