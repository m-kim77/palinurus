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
import { makeProof, makeTerminalProof, newSessionKey, randomHex, SESSION_PROOF_CAP, verifySessionAnswer, verifyTerminalProof, type PeerRole } from '../src/protocol.ts';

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

describe('terminal session proof', () => {
  const SECRET = '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';
  const NONCE = '0123456789abcdef0123456789abcdef';
  const TERMINAL = 'T3STSESSIONID234567ABCDEFG';

  it('is the HMAC the Go server computes (fixed vector), bound to nonce, connection, terminal id and secret', async () => {
    const proof = await makeTerminalProof(SECRET, NONCE, 'ab12cd34ef56', TERMINAL);
    assert.equal(proof, 'f06b535e00cd1a32aad086159e1a7ec4a23e3eafdec98eab07caa25cab6ecaa8');
    assert.equal(await verifyTerminalProof(SECRET, NONCE, 'ab12cd34ef56', TERMINAL, proof), true);
    assert.equal(await verifyTerminalProof(SECRET, `${NONCE}0`, 'ab12cd34ef56', TERMINAL, proof), false);
    assert.equal(await verifyTerminalProof(SECRET, NONCE, 'ab12cd34ef57', TERMINAL, proof), false);
    assert.equal(await verifyTerminalProof(SECRET, NONCE, 'ab12cd34ef56', 'OTHER', proof), false);
    assert.equal(await verifyTerminalProof('ff'.repeat(32), NONCE, 'ab12cd34ef56', TERMINAL, proof), false);
    assert.equal(await verifyTerminalProof(SECRET, NONCE, 'ab12cd34ef56', TERMINAL, 'nope'), false);
  });

  it('the hub passes a relay’s well-formed terminal proof on to the panel, and drops a malformed one', async () => {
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
    const proof = await makeTerminalProof(SECRET, NONCE, session, TERMINAL);
    const signature = await key.sign(NONCE, session);
    relay.send({ type: 'answer', nonce: NONCE, signature, terminal: TERMINAL, terminal_proof: proof });
    relay.send({ type: 'answer', nonce: NONCE, signature, terminal: 'bad id!', terminal_proof: 'zz' });
    await until('answers', () => panel.of('answer').length === 2);
    const [good, bad] = panel.of('answer');
    assert.equal(good.terminal, TERMINAL);
    assert.equal(good.terminal_proof, proof);
    assert.equal(bad.terminal, undefined);
    assert.equal(bad.terminal_proof, undefined);
    assert.equal(bad.signature, signature);
  });
});
