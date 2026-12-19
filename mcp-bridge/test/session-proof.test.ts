/**
 * Session proof (workspaces §3.4) on the Node hub and relay: `register`, challenge routing, the
 * signed `answer`, `bye` versus a dropped connection, and older peers that know none of it.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import { Bridge } from '../src/bridge.ts';
import { Hub } from '../src/hub.ts';
import { makeProof, callStampTime, laneCallProofData, makeCallProof, newCallStamp, newSessionKey, proveLaneCall, randomHex, SESSION_PROOF_CAP, verifyLaneCall, verifySessionAnswer, verifyCallProof, type PeerRole } from '../src/protocol.ts';

const TOKEN = randomHex(32);
const TOOLS = [{ name: 'get_page', description: 'Get the page', parameters: { type: 'object', properties: {} } }];

const cleanups: (() => unknown)[] = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
});

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}

const until = async (what: string, ok: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

type Msg = Record<string, unknown>;

/** A raw peer; a panel announces session proofs unless `caps` is false. */
function peer(port: number, role: PeerRole, opts: { caps?: boolean; onReady?: (send: (m: Msg) => void) => void } = {}) {
  const got: Msg[] = [];
  const state = { ready: false, closeCode: 0 };
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
  const send = (m: Msg) => ws.send(JSON.stringify(m));
  ws.on('error', () => {});
  ws.on('close', (code) => (state.closeCode = code));
  ws.on('message', async (data) => {
    const msg = JSON.parse(String(data)) as Msg;
    got.push(msg);
    if (msg.type === 'hello') {
      const mine = randomHex();
      const caps = role === 'panel' && opts.caps !== false ? { caps: [SESSION_PROOF_CAP] } : {};
      send({ type: 'auth', role, nonce: mine, proof: await makeProof(TOKEN, role, msg.nonce as string, mine), ...caps });
    } else if (msg.type === 'ready') {
      state.ready = true;
      opts.onReady?.(send);
    }
  });
  cleanups.push(() => ws.terminate());
  return { ws, got, state, send, of: (type: string) => got.filter((m) => m.type === type) };
}

const panelOn = (port: number, caps = true) => peer(port, 'panel', { caps, onReady: (send) => send({ type: 'tools', tools: TOOLS }) });

function bridgeOn(port: number) {
  const b = new Bridge({ port, token: TOKEN, waitMs: 500 });
  b.start();
  cleanups.push(() => b.close());
  return b;
}

/** Challenges `session` and returns the answer the panel got, once it comes. */
async function challenge(panel: ReturnType<typeof peer>, session: unknown) {
  const nonce = randomHex();
  panel.send({ type: 'challenge', session, nonce });
  await until(`answer for ${String(session)}`, () => panel.of('answer').some((m) => m.nonce === nonce));
  return { nonce, answer: panel.of('answer').find((m) => m.nonce === nonce)! };
}

describe('register', () => {
  it('the hub registers its own session and each relay registers its own, with different keys', async () => {
    const port = await freePort();
    const hub = bridgeOn(port);
    await until('hub', () => hub.role === 'hub');
    const relay = bridgeOn(port);
    await until('relay', () => relay.role === 'relay');
    const panel = panelOn(port);
    await until('two registrations', () => panel.of('register').length === 2);
    const [a, b] = panel.of('register');
    assert.match(a.session as string, /^[0-9a-f]{12}$/);
    assert.match(a.key as string, /^04[0-9a-f]{128}$/);
    assert.notEqual(a.session, b.session);
    assert.notEqual(a.key, b.key);
  });

  it('a relay registering while the panel is connected is announced at once, and only its first key counts', async () => {
    const hub = new Hub({ port: await freePort(), token: TOKEN });
    await hub.listen();
    cleanups.push(() => hub.close());
    const panel = panelOn(hub.port);
    await until('panel', () => panel.state.ready);
    const relay = peer(hub.port, 'relay');
    await until('relay', () => relay.state.ready);
    const first = (await newSessionKey()).publicKey;
    relay.send({ type: 'register', key: first });
    relay.send({ type: 'register', key: (await newSessionKey()).publicKey });
    relay.send({ type: 'register', key: 'not-a-key' });
    await until('register', () => panel.of('register').length === 1);
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(panel.of('register').map((m) => m.key), [first]);
  });

  it('an older panel (no caps) gets no register, challenge answers or session-drop', async () => {
    const port = await freePort();
    const hub = bridgeOn(port);
    await until('hub', () => hub.role === 'hub');
    const panel = panelOn(port, false);
    const relay = peer(port, 'relay');
    await until('ready', () => panel.state.ready && relay.state.ready);
    relay.send({ type: 'register', key: (await newSessionKey()).publicKey });
    relay.send({ type: 'call', id: 'x', name: 'get_page', args: {} });
    await until('call', () => panel.of('call').length === 1);
    relay.ws.terminate();
    await until('end', () => panel.of('session-end').length === 1);
    assert.deepEqual(panel.of('register'), []);
    assert.deepEqual(panel.of('session-drop'), []);
  });
});

describe('challenge and answer', () => {
  it('the hub signs for its own session and routes a relay session’s challenge to that relay; both verify', async () => {
    const port = await freePort();
    const hub = bridgeOn(port);
    await until('hub', () => hub.role === 'hub');
    const relay = bridgeOn(port);
    await until('relay', () => relay.role === 'relay');
    const panel = panelOn(port);
    await until('registrations', () => panel.of('register').length === 2);
    for (const reg of panel.of('register')) {
      const { nonce, answer } = await challenge(panel, reg.session);
      assert.equal(answer.session, reg.session, 'the hub names the session');
      assert.equal(await verifySessionAnswer(reg.key, nonce, reg.session, answer.signature), true);
      // The same signature proves nothing for another session, another challenge or another key.
      const other = panel.of('register').find((m) => m.session !== reg.session)!;
      assert.equal(await verifySessionAnswer(reg.key, nonce, other.session, answer.signature), false);
      assert.equal(await verifySessionAnswer(reg.key, randomHex(), reg.session, answer.signature), false);
      assert.equal(await verifySessionAnswer(other.key, nonce, reg.session, answer.signature), false);
    }
  });

  it('a relay that signs with another key than it registered fails verification', async () => {
    const hub = new Hub({ port: await freePort(), token: TOKEN });
    await hub.listen();
    cleanups.push(() => hub.close());
    const panel = panelOn(hub.port);
    const registered = await newSessionKey();
    const signing = await newSessionKey();
    const relay = peer(hub.port, 'relay');
    await until('ready', () => panel.state.ready && relay.state.ready);
    relay.send({ type: 'register', key: registered.publicKey });
    await until('register', () => panel.of('register').length === 1);
    const { session } = panel.of('register')[0];
    panel.send({ type: 'challenge', session, nonce: randomHex() });
    await until('challenge at the relay', () => relay.of('challenge').length === 1);
    const c = relay.of('challenge')[0];
    assert.equal(c.session, session);
    relay.send({ type: 'answer', nonce: c.nonce, signature: await signing.sign(c.nonce as string, c.session as string), session: 'forged' });
    await until('answer', () => panel.of('answer').length === 1);
    const a = panel.of('answer')[0];
    assert.equal(a.session, session, 'the relay cannot name another session');
    assert.equal(await verifySessionAnswer(registered.publicKey, c.nonce, session, a.signature), false);
  });

  it('a challenge for an unknown or unregistered session goes nowhere', async () => {
    const hub = new Hub({ port: await freePort(), token: TOKEN });
    await hub.listen();
    cleanups.push(() => hub.close());
    const panel = panelOn(hub.port);
    const old = peer(hub.port, 'relay');
    await until('ready', () => panel.state.ready && old.state.ready);
    old.send({ type: 'call', id: 'c', name: 'get_page', args: {} });
    await until('call', () => panel.of('call').length === 1);
    panel.send({ type: 'challenge', session: panel.of('call')[0].session, nonce: randomHex() });
    panel.send({ type: 'challenge', session: 'abcdef012345', nonce: randomHex() });
    await new Promise((r) => setTimeout(r, 150));
    assert.deepEqual(old.of('challenge'), []);
    assert.deepEqual(panel.of('answer'), []);
  });
});

describe('end versus drop', () => {
  it('a relay that says bye ends its session; one whose connection drops is dropped', async () => {
    const hub = new Hub({ port: await freePort(), token: TOKEN });
    await hub.listen();
    cleanups.push(() => hub.close());
    const panel = panelOn(hub.port);
    const leaving = peer(hub.port, 'relay');
    const dropping = peer(hub.port, 'relay');
    await until('ready', () => panel.state.ready && leaving.state.ready && dropping.state.ready);
    for (const r of [leaving, dropping]) r.send({ type: 'call', id: 'c', name: 'get_page', args: {} });
    await until('calls', () => panel.of('call').length === 2);
    const sessions = panel.of('call').map((m) => m.session);
    leaving.send({ type: 'bye' });
    await until('end', () => panel.of('session-end').length === 1);
    dropping.ws.terminate();
    await until('drop', () => panel.of('session-drop').length === 1);
    assert.deepEqual([panel.of('session-end')[0].session, panel.of('session-drop')[0].session].sort(), [...sessions].sort());
    assert.equal(panel.of('session-end')[0].session, panel.of('call')[0].session);
  });

  it('a Bridge relay that closes says bye; a hub that closes ends its own session before its socket goes', async () => {
    const port = await freePort();
    const hub = bridgeOn(port);
    await until('hub', () => hub.role === 'hub');
    const relay = bridgeOn(port);
    await until('relay', () => relay.role === 'relay');
    const panel = panelOn(port);
    await until('registrations', () => panel.of('register').length === 2);
    const [own, relayed] = panel.of('register');
    await relay.close();
    await until('relay end', () => panel.of('session-end').length === 1);
    assert.equal(panel.of('session-end')[0].session, relayed.session);
    await hub.close();
    await until('hub end', () => panel.of('session-end').length === 2);
    assert.equal(panel.of('session-end')[1].session, own.session);
    assert.deepEqual(panel.of('session-drop'), []);
    await until('closed', () => panel.state.closeCode !== 0);
  });
});

describe('return after a relay change', () => {
  it('a relay that lost its hub comes back on a new session with the same key and proves it; a replayed answer and a new process cannot', async () => {
    const port = await freePort();
    const first = bridgeOn(port);
    await until('hub', () => first.role === 'hub');
    const second = bridgeOn(port);
    await until('relay', () => second.role === 'relay');
    const before = panelOn(port);
    await until('registrations', () => before.of('register').length === 2);
    const kept = before.of('register')[1];
    const recorded = await challenge(before, kept.session);

    // The hub process ends: its relay takes over and registers again, on a new session, with the same key.
    await first.close();
    await until('takeover', () => second.role === 'hub');
    const after = panelOn(port);
    await until('register on the new hub', () => after.of('register').length === 1);
    const back = after.of('register')[0];
    assert.notEqual(back.session, kept.session);
    assert.equal(back.key, kept.key);
    const { nonce, answer } = await challenge(after, back.session);
    assert.equal(await verifySessionAnswer(kept.key, nonce, back.session, answer.signature), true);
    // A recorded answer replayed for the new session proves nothing: it was signed for the old one.
    assert.equal(await verifySessionAnswer(kept.key, recorded.nonce, back.session, recorded.answer.signature), false);

    // A new process has a key of its own: it cannot answer for the old one.
    const newcomer = bridgeOn(port);
    await until('newcomer', () => newcomer.role === 'relay');
    await until('newcomer register', () => after.of('register').length === 2);
    const fresh = after.of('register')[1];
    assert.notEqual(fresh.key, kept.key);
    const proof = await challenge(after, fresh.session);
    assert.equal(await verifySessionAnswer(kept.key, proof.nonce, fresh.session, proof.answer.signature), false);
  });
});

describe('terminal call proof', () => {
  const SECRET = '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';
  const STAMP = '1766000000000.0123456789abcdef0123456789abcdef';
  const TERMINAL = 'T3STSESSIONID234567ABCDEFG';
  const SESSION = 'a1b2c3d4e5f6';
  const ARGS = '{"ref":4,"text":"héllo <&>"}';
  // Go's callMAC computes the same bytes (helper/bridge/terminal_test.go).
  const VECTOR = '3b125f9dab84ab85dbce235b0a41ac4e3b244f56df6b66859e15365a3bb9887f';

  it('is the HMAC the Go server computes (fixed vector), bound to terminal id, stamp, tool, arguments and secret', async () => {
    const proof = await makeCallProof(SECRET, SESSION, TERMINAL, STAMP, 'click', ARGS);
    assert.equal(proof, VECTOR);
    assert.equal(await verifyCallProof(SECRET, SESSION, TERMINAL, STAMP, 'click', ARGS, proof), true);
    assert.equal(await verifyCallProof(SECRET, SESSION, 'OTHER', STAMP, 'click', ARGS, proof), false);
    assert.equal(await verifyCallProof(SECRET, SESSION, TERMINAL, STAMP.replace('.0', '.1'), 'click', ARGS, proof), false);
    assert.equal(await verifyCallProof(SECRET, SESSION, TERMINAL, STAMP, 'type', ARGS, proof), false);
    assert.equal(await verifyCallProof(SECRET, SESSION, TERMINAL, STAMP, 'click', `${ARGS} `, proof), false);
    assert.equal(await verifyCallProof('ff'.repeat(32), SESSION, TERMINAL, STAMP, 'click', ARGS, proof), false);
    assert.equal(await verifyCallProof(SECRET, 'b2b2b2b2b2b2', TERMINAL, STAMP, 'click', ARGS, proof), false);
    assert.equal(await verifyCallProof(SECRET, SESSION, TERMINAL, STAMP, 'click', ARGS, 'nope'), false);
    // A tool name with a newline could shift the fields of the MACed text.
    assert.equal(await verifyCallProof(SECRET, SESSION, TERMINAL, STAMP, 'click\n' + ARGS, '', proof), false);
    assert.equal(callStampTime(STAMP), 1766000000000);
  });

  it('the hub passes a relay’s call proof to the panel unchanged, and its own session id with it', async () => {
    const hub = new Hub({ port: await freePort(), token: TOKEN });
    await hub.listen();
    cleanups.push(() => hub.close());
    const panel = panelOn(hub.port);
    await until('panel', () => panel.state.ready);
    const relay = peer(hub.port, 'relay');
    await until('relay', () => relay.state.ready);
    const proof = await makeCallProof(SECRET, SESSION, TERMINAL, STAMP, 'click', ARGS);
    relay.send({ type: 'call', id: 'a', name: 'click', args: { ref: 4 }, session_id: TERMINAL, tcall: STAMP, targs: ARGS, tproof: proof });
    await until('call', () => panel.of('call').length === 1);
    const call = panel.of('call')[0];
    assert.deepEqual([call.session_id, call.tcall, call.targs, call.tproof], [TERMINAL, STAMP, ARGS, proof]);
  });

  it('the hub no longer vouches for a terminal session in an answer: a relay’s terminal fields are dropped', async () => {
    const hub = new Hub({ port: await freePort(), token: TOKEN });
    await hub.listen();
    cleanups.push(() => hub.close());
    const panel = panelOn(hub.port);
    await until('panel', () => panel.state.ready);
    const relay = peer(hub.port, 'relay');
    await until('relay', () => relay.state.ready);
    const key = await newSessionKey();
    relay.send({ type: 'register', key: key.publicKey });
    await until('register', () => panel.of('register').length === 1);
    const session = panel.of('register')[0].session as string;
    const signature = await key.sign(SECRET.slice(0, 32), session);
    relay.send({ type: 'answer', nonce: SECRET.slice(0, 32), signature, terminal: TERMINAL, terminal_proof: 'a'.repeat(64) });
    await until('answer', () => panel.of('answer').length === 1);
    const [answer] = panel.of('answer');
    assert.equal(answer.terminal, undefined);
    assert.equal(answer.terminal_proof, undefined);
    assert.equal(answer.signature, signature);
  });
});

describe('lane call proof', () => {
  const STAMP = '1766000000000.0123456789abcdef0123456789abcdef';
  const ARGS = '{"ref":4,"text":"héllo <&>"}';
  const SESSION = '0123456789ab';

  /** Makes one call on `bridge` while `panel` answers it; returns the call as the panel got it. */
  async function callOn(bridge: Bridge, panel: ReturnType<typeof peer>, name: string, args: Msg) {
    const before = panel.of('call').length;
    const done = bridge.call(name, args, 'test');
    await until('call', () => panel.of('call').length === before + 1);
    const call = panel.of('call')[before];
    panel.send({ type: 'result', id: call.id, text: 'ok' });
    await done;
    return call;
  }

  it('signs the bytes the Go relay signs, bound to session, stamp, tool and argument text', async () => {
    assert.equal(new TextDecoder().decode(laneCallProofData(SESSION, STAMP, 'click', ARGS)), `palinurus-lane-call/1\n${SESSION}\n${STAMP}\nclick\n${ARGS}`);
    const key = await newSessionKey();
    const sig = await key.signCall(SESSION, STAMP, 'click', ARGS);
    assert.match(sig, /^[0-9a-f]{128}$/);
    const check = (session: string, stamp: string, name: string, text: string, signature = sig, k = key.publicKey) => verifyLaneCall(k, session, stamp, name, text, signature);
    assert.equal(await check(SESSION, STAMP, 'click', ARGS), true);
    assert.equal(await check('ba9876543210', STAMP, 'click', ARGS), false, 'relabelled to another session');
    assert.equal(await check(SESSION, STAMP.replace('.0', '.1'), 'click', ARGS), false, 'another stamp');
    assert.equal(await check(SESSION, STAMP, 'type', ARGS), false, 'another tool');
    assert.equal(await check(SESSION, STAMP, 'click', `${ARGS} `), false, 'changed arguments');
    assert.equal(await check(SESSION, STAMP, 'click', ARGS, 'nope'), false, 'malformed signature');
    assert.equal(await check(SESSION, STAMP, 'click', ARGS, sig, (await newSessionKey()).publicKey), false, 'another process’s key');
    // A challenge signature is not a call signature, and the other way round.
    assert.equal(await check(SESSION, STAMP, 'click', ARGS, await key.sign(STAMP, SESSION)), false);
    assert.equal(await verifySessionAnswer(key.publicKey, randomHex(), SESSION, sig), false);
    // A tool name with a newline could shift the fields of the signed text.
    assert.equal(await check(SESSION, STAMP, 'click\n' + ARGS, ''), false);
  });

  it('proves nothing without a key, a session, a usable tool name or arguments it can cover', async () => {
    const key = await newSessionKey();
    assert.equal(await proveLaneCall(null, SESSION, 'click', {}), null);
    assert.equal(await proveLaneCall(key, undefined, 'click', {}), null);
    assert.equal(await proveLaneCall(key, 'not hex', 'click', {}), null);
    assert.equal(await proveLaneCall(key, SESSION, 'click\nx', {}), null);
    const proof = (await proveLaneCall(key, SESSION, 'click', { a: 1 }, 1766000000000))!;
    assert.deepEqual([proof.targs, callStampTime(proof.tcall)], ['{"a":1}', 1766000000000]);
    assert.equal(await verifyLaneCall(key.publicKey, SESSION, proof.tcall, 'click', proof.targs, proof.lproof), true);
    assert.notEqual(newCallStamp(), newCallStamp());
  });

  it('the hub and a relay each sign every call for their own session, under the key they registered', async () => {
    const port = await freePort();
    const hub = bridgeOn(port);
    await until('hub', () => hub.role === 'hub');
    const relay = bridgeOn(port);
    await until('relay', () => relay.role === 'relay');
    const panel = panelOn(port);
    await until('two registrations', () => panel.of('register').length === 2);
    const [first, second] = panel.of('register');
    const args = { ref: 4, text: 'héllo <&>' };
    for (const [bridge, label] of [[hub, 'hub'], [relay, 'relay']] as const) {
      const call = await callOn(bridge, panel, 'click', args);
      const reg = panel.of('register').find((r) => r.session === call.session);
      assert.ok(reg, `${label}'s call came in as a session the panel has a key for`);
      assert.ok([first.session, second.session].includes(call.session));
      assert.equal(call.targs, JSON.stringify(args));
      assert.equal(await verifyLaneCall(reg.key, call.session, call.tcall, 'click', call.targs, call.lproof), true, label);
      // The same signature, moved by a hub to the other session, does not verify.
      const other = panel.of('register').find((r) => r.session !== call.session)!;
      assert.equal(await verifyLaneCall(reg.key, other.session, call.tcall, 'click', call.targs, call.lproof), false);
      assert.equal(await verifyLaneCall(other.key, call.session, call.tcall, 'click', call.targs, call.lproof), false);
    }
    const again = await callOn(relay, panel, 'click', args);
    const last = panel.of('call').at(-2)!;
    assert.notEqual(again.tcall, last.tcall, 'a stamp is never used twice');
  });

  it('the hub tells a relay its session in ready, and overwrites any session a relay puts on a call', async () => {
    const hub = new Hub({ port: await freePort(), token: TOKEN });
    await hub.listen();
    cleanups.push(() => hub.close());
    const panel = panelOn(hub.port);
    await until('panel', () => panel.state.ready);
    const relay = peer(hub.port, 'relay');
    await until('relay', () => relay.state.ready);
    const given = relay.of('ready')[0].session as string;
    assert.match(given, /^[0-9a-f]{12}$/);
    assert.equal(panel.of('ready')[0].session, undefined, 'a panel is given no session');
    const key = await newSessionKey();
    relay.send({ type: 'register', key: key.publicKey });
    await until('register', () => panel.of('register').length === 1);
    assert.equal(panel.of('register')[0].session, given);
    const proof = (await proveLaneCall(key, given, 'click', { ref: 4 }))!;
    relay.send({ type: 'call', id: 'a', name: 'click', args: { ref: 5 }, session: 'ffffffffffff', ...proof });
    await until('call', () => panel.of('call').length === 1);
    const call = panel.of('call')[0];
    assert.deepEqual([call.session, call.tcall, call.targs, call.lproof], [given, proof.tcall, proof.targs, proof.lproof]);
  });

  it('a relay of a hub that gives no session sends its calls unsigned (an old hub: the panel counts them unproven)', async () => {
    const key = await newSessionKey();
    assert.equal(await proveLaneCall(key, undefined, 'click', {}), null);
  });
});
