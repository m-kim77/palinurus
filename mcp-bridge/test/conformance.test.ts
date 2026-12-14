/**
 * The scenarios of docs/bridge-protocol.md ("Conformance scenarios"), run against the Node hub and
 * relay with raw WebSocket peers. The Go implementation runs the same list (design doc, chapter 8).
 * Scenario ids (C1, C2, …) match the document.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import { Bridge } from '../src/bridge.ts';
import { Hub, NOT_CONNECTED } from '../src/hub.ts';
import { CLOSE, makeProof, PROTOCOL_VERSION, randomHex, type PeerRole } from '../src/protocol.ts';
import { JoinError, Relay } from '../src/relay.ts';

const TOKEN = randomHex(32);
const TOOLS = [
  { name: 'get_page', description: 'Get the page', parameters: { type: 'object', properties: {} }, x_future: 'kept' },
  { name: 'click', description: 'Click', parameters: { type: 'object', properties: { ref: { type: 'integer' } } } },
];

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

async function startHub(port?: number) {
  const hub = new Hub({ port: port ?? (await freePort()), token: TOKEN });
  await hub.listen();
  cleanups.push(() => hub.close());
  return hub;
}

type Msg = Record<string, unknown>;

/** A raw peer: speaks the handshake by hand and records every message it gets. */
function peer(port: number, role: PeerRole, opts: { token?: string; origin?: string; onReady?: (send: (m: Msg) => void) => void } = {}) {
  const got: Msg[] = [];
  const state = { ready: false, closeCode: 0, unexpected: 0 };
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`, opts.origin ? { origin: opts.origin } : {});
  const send = (m: Msg) => ws.send(JSON.stringify(m));
  let expected = '';
  ws.on('error', () => {});
  ws.on('unexpected-response', (_q, res) => (state.unexpected = res.statusCode ?? -1));
  ws.on('close', (code) => (state.closeCode = code));
  ws.on('message', async (data) => {
    const msg = JSON.parse(String(data)) as Msg;
    got.push(msg);
    if (msg.type === 'hello') {
      const mine = randomHex();
      expected = await makeProof(TOKEN, 'hub', msg.nonce as string, mine);
      send({ type: 'auth', role, nonce: mine, proof: await makeProof(opts.token ?? TOKEN, role, msg.nonce as string, mine) });
    } else if (msg.type === 'ready') {
      assert.equal(msg.proof, expected, 'the hub proves it has the token');
      state.ready = true;
      opts.onReady?.(send);
    }
  });
  cleanups.push(() => ws.terminate());
  return { ws, got, state, send, of: (type: string) => got.filter((m) => m.type === type) };
}

const panelOn = (port: number) => peer(port, 'panel', { onReady: (send) => send({ type: 'tools', tools: TOOLS }) });

describe('C1-C6 handshake', () => {
  it('C1 the hub says hello first, with the protocol version and a hex nonce', async () => {
    const hub = await startHub();
    const p = peer(hub.port, 'panel');
    await until('hello', () => p.got.length > 0);
    assert.equal(p.got[0].type, 'hello');
    assert.equal(p.got[0].v, PROTOCOL_VERSION);
    assert.match(p.got[0].nonce as string, /^[0-9a-f]{16,128}$/);
  });

  it('C2 a panel and a relay with the right token get ready', async () => {
    const hub = await startHub();
    const relay = peer(hub.port, 'relay');
    await until('relay ready', () => relay.state.ready);
    assert.deepEqual(relay.of('tools').map((m) => m.tools), [null], 'a relay is told the current list on joining (null: no panel yet)');
    const panel = panelOn(hub.port);
    await until('panel ready', () => panel.state.ready);
  });

  it('C3 a wrong token is closed with 4001 and gets no ready', async () => {
    const hub = await startHub();
    for (const role of ['panel', 'relay'] as const) {
      const p = peer(hub.port, role, { token: randomHex(32) });
      await until('close', () => p.state.closeCode !== 0);
      assert.equal(p.state.closeCode, CLOSE.auth);
      assert.equal(p.of('ready').length, 0);
    }
  });

  it('C4 anything but one well-formed auth first is closed with 4004', async () => {
    const hub = await startHub();
    const bad: Msg[] = [
      { type: 'call', id: '1', name: 'click', args: {} },
      { type: 'auth', role: 'admin', nonce: randomHex(), proof: 'x' },
      { type: 'auth', role: 'relay', nonce: 'nothex', proof: 'x' },
    ];
    for (const m of bad) {
      const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/`);
      cleanups.push(() => ws.terminate());
      let code = 0;
      ws.on('error', () => {});
      ws.on('close', (c) => (code = c));
      ws.on('open', () => ws.send(JSON.stringify(m)));
      await until('close', () => code !== 0);
      assert.equal(code, CLOSE.protocol, JSON.stringify(m));
    }
  });

  it('C5 a second panel is closed with 4002 and the first stays', async () => {
    const hub = await startHub();
    const first = panelOn(hub.port);
    await until('first', () => first.state.ready);
    const second = panelOn(hub.port);
    await until('busy', () => second.state.closeCode !== 0);
    assert.equal(second.state.closeCode, CLOSE.busy);
    assert.equal(first.ws.readyState, WebSocket.OPEN);
  });

  it('C6 a page origin is refused with HTTP 403 before any handshake', async () => {
    const hub = await startHub();
    const p = peer(hub.port, 'panel', { origin: 'http://evil.test' });
    await until('403', () => p.state.unexpected !== 0);
    assert.equal(p.state.unexpected, 403);
  });

  it('C7 a hub with another protocol version makes the relay give up with kind "version"', async () => {
    const { WebSocketServer } = await import('ws');
    const port = await freePort();
    const wss = new WebSocketServer({ port, host: '127.0.0.1' });
    cleanups.push(() => new Promise((r) => wss.close(r)));
    wss.on('connection', (ws) => ws.send(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION + 1, nonce: randomHex() })));
    await assert.rejects(new Relay({ port, token: TOKEN }).join(), (e: unknown) => e instanceof JoinError && e.kind === 'version');
  });
});

describe('C8-C9 tools', () => {
  it('C8 the panel list reaches a relay unchanged (unknown tool fields kept), and null when the panel leaves', async () => {
    const hub = await startHub();
    const relay = peer(hub.port, 'relay');
    await until('relay', () => relay.state.ready);
    const panel = panelOn(hub.port);
    await until('list', () => relay.of('tools').length === 2);
    assert.deepEqual(relay.of('tools')[1].tools, TOOLS);
    panel.ws.close();
    await until('null', () => relay.of('tools').length === 3);
    assert.equal(relay.of('tools')[2].tools, null);
  });

  it('C9 a malformed tool list from the panel is closed with 4004', async () => {
    const hub = await startHub();
    const p = peer(hub.port, 'panel', { onReady: (send) => send({ type: 'tools', tools: [{ name: 1 }] }) });
    await until('close', () => p.state.closeCode !== 0);
    assert.equal(p.state.closeCode, CLOSE.protocol);
  });
});

describe('C10-C16 calls', () => {
  it('C10 a relay call reaches the panel under a hub id plus a hub-made session, and the result comes back under the relay id', async () => {
    const hub = await startHub();
    const panel = panelOn(hub.port);
    const relay = peer(hub.port, 'relay');
    await until('ready', () => panel.state.ready && relay.state.ready);
    relay.send({ type: 'call', id: 'r-1', name: 'click', args: { ref: 4 }, client: 'codex-mcp-client' });
    await until('call', () => panel.of('call').length === 1);
    const call = panel.of('call')[0];
    assert.deepEqual({ name: call.name, args: call.args, client: call.client }, { name: 'click', args: { ref: 4 }, client: 'codex-mcp-client' });
    assert.notEqual(call.id, 'r-1');
    assert.match(call.session as string, /^[0-9a-f]{12}$/);
    panel.send({ type: 'result', id: call.id, text: 'ok', images: ['data:image/png;base64,AA=='], error: true, declined: true });
    await until('result', () => relay.of('result').length === 1);
    assert.deepEqual(relay.of('result')[0], { type: 'result', id: 'r-1', text: 'ok', images: ['data:image/png;base64,AA=='], error: true, declined: true });
  });

  it('C11 unknown fields on a call reach the panel, and unknown fields on a result reach the relay (session_id, client_label, request_id)', async () => {
    const hub = await startHub();
    const panel = panelOn(hub.port);
    const relay = peer(hub.port, 'relay');
    await until('ready', () => panel.state.ready && relay.state.ready);
    relay.send({ type: 'call', id: 'a', name: 'get_page', args: {}, client: 'claude-code', session_id: 'S-9', client_label: 'Claude Code · Move', request_id: 'req-1', future: { n: 1 } });
    await until('call', () => panel.of('call').length === 1);
    const call = panel.of('call')[0];
    assert.equal(call.session_id, 'S-9');
    assert.equal(call.client_label, 'Claude Code · Move');
    assert.equal(call.request_id, 'req-1');
    assert.deepEqual(call.future, { n: 1 });
    assert.equal(call.client, 'claude-code', 'the old name string is untouched');
    panel.send({ type: 'result', id: call.id, text: 'ok', request_id: 'req-1', future: [1, 2] });
    await until('result', () => relay.of('result').length === 1);
    const res = relay.of('result')[0];
    assert.equal(res.id, 'a');
    assert.equal(res.request_id, 'req-1');
    assert.deepEqual(res.future, [1, 2]);
  });

  it('C12 a relay cannot set the hub-owned fields: the hub id and session win', async () => {
    const hub = await startHub();
    const panel = panelOn(hub.port);
    const relay = peer(hub.port, 'relay');
    await until('ready', () => panel.state.ready && relay.state.ready);
    relay.send({ type: 'call', id: 'a', name: 'get_page', args: {}, session: 'forged' });
    relay.send({ type: 'call', id: 'b', name: 'get_page', args: {} });
    await until('calls', () => panel.of('call').length === 2);
    const [a, b] = panel.of('call');
    assert.equal(a.type, 'call');
    assert.notEqual(a.session, 'forged');
    assert.equal(a.session, b.session, 'one relay, one session');
    assert.notEqual(a.id, b.id);
  });

  it('C13 two relays are two sessions', async () => {
    const hub = await startHub();
    const panel = panelOn(hub.port);
    const r1 = peer(hub.port, 'relay');
    const r2 = peer(hub.port, 'relay');
    await until('ready', () => panel.state.ready && r1.state.ready && r2.state.ready);
    r1.send({ type: 'call', id: '1', name: 'get_page', args: {} });
    r2.send({ type: 'call', id: '1', name: 'get_page', args: {} });
    await until('calls', () => panel.of('call').length === 2);
    const [a, b] = panel.of('call');
    assert.notEqual(a.session, b.session);
    panel.send({ type: 'result', id: b.id, text: 'second' });
    await until('r2', () => r2.of('result').length === 1);
    assert.equal(r1.of('result').length, 0, 'a result goes only to the relay that asked');
  });

  it('C14 a call with no panel is answered at once with the not-connected error', async () => {
    const hub = await startHub();
    const relay = peer(hub.port, 'relay');
    await until('ready', () => relay.state.ready);
    relay.send({ type: 'call', id: 'x', name: 'get_page', args: {} });
    await until('result', () => relay.of('result').length === 1);
    assert.deepEqual(relay.of('result')[0], { type: 'result', id: 'x', text: NOT_CONNECTED, error: true });
  });

  it('C15 a relay cancel is passed to the panel under the hub id and answered "Cancelled."', async () => {
    const hub = await startHub();
    const panel = panelOn(hub.port);
    const relay = peer(hub.port, 'relay');
    await until('ready', () => panel.state.ready && relay.state.ready);
    relay.send({ type: 'call', id: 'c', name: 'click', args: {} });
    await until('call', () => panel.of('call').length === 1);
    relay.send({ type: 'cancel', id: 'c' });
    await until('cancel', () => panel.of('cancel').length === 1);
    assert.equal(panel.of('cancel')[0].id, panel.of('call')[0].id);
    await until('result', () => relay.of('result').length === 1);
    assert.deepEqual(relay.of('result')[0], { type: 'result', id: 'c', text: 'Cancelled.', error: true });
  });

  it('C16 when the panel leaves mid-call the relay gets an error result and null tools', async () => {
    const hub = await startHub();
    const panel = panelOn(hub.port);
    const relay = peer(hub.port, 'relay');
    await until('ready', () => panel.state.ready && relay.state.ready);
    relay.send({ type: 'call', id: 'p', name: 'click', args: {} });
    await until('call', () => panel.of('call').length === 1);
    panel.ws.close();
    await until('result', () => relay.of('result').length === 1);
    const r = relay.of('result')[0];
    assert.equal(r.id, 'p');
    assert.equal(r.error, true);
    assert.match(r.text as string, /side panel disconnected during this call/);
    assert.equal(relay.of('tools').at(-1)?.tools, null);
  });
});

describe('C17 relay leaving', () => {
  it('cancels its calls and ends its session at the panel', async () => {
    const hub = await startHub();
    const panel = panelOn(hub.port);
    const relay = peer(hub.port, 'relay');
    await until('ready', () => panel.state.ready && relay.state.ready);
    relay.send({ type: 'call', id: 'g', name: 'click', args: {} });
    await until('call', () => panel.of('call').length === 1);
    const { id, session } = panel.of('call')[0];
    relay.ws.close();
    await until('end', () => panel.of('session-end').length === 1);
    assert.deepEqual(panel.of('cancel').map((m) => m.id), [id]);
    assert.equal(panel.of('session-end')[0].session, session);
  });
});

describe('C18-C19 hub succession', () => {
  it('C18 when the hub goes away its relay becomes the hub, and the panel can reconnect to it', async () => {
    const port = await freePort();
    const first = new Bridge({ port, token: TOKEN, waitMs: 500 });
    first.start();
    cleanups.push(() => first.close());
    await until('hub', () => first.role === 'hub');
    const second = new Bridge({ port, token: TOKEN, waitMs: 500 });
    second.start();
    cleanups.push(() => second.close());
    await until('relay', () => second.role === 'relay');
    const panel = panelOn(port);
    await until('tools at relay', () => second.tools != null);
    first.close();
    await until('panel dropped', () => panel.state.closeCode !== 0);
    await until('takeover', () => second.role === 'hub');
    const again = panelOn(port);
    await until('panel on the new hub', () => again.state.ready && second.tools != null);
    const r = second.call('get_page', {}, 'codex-mcp-client');
    await until('call', () => again.of('call').length === 1);
    again.send({ type: 'result', id: again.of('call')[0].id, text: 'back' });
    assert.equal((await r).text, 'back');
  });

  it('C19 with several relays exactly one becomes the hub and the others join it', async () => {
    const port = await freePort();
    const make = () => {
      const b = new Bridge({ port, token: TOKEN, waitMs: 500 });
      b.start();
      cleanups.push(() => b.close());
      return b;
    };
    const first = make();
    await until('hub', () => first.role === 'hub');
    const rest = [make(), make(), make()];
    await until('relays', () => rest.every((b) => b.role === 'relay'));
    first.close();
    await until('settled', () => rest.filter((b) => b.role === 'hub').length === 1 && rest.filter((b) => b.role === 'relay').length === 2, 10000);
  });

  it('C20 a relay whose hub dies mid-call gets an error result (the action may have happened)', async () => {
    const port = await freePort();
    const hub = new Hub({ port, token: TOKEN });
    await hub.listen();
    const panel = panelOn(port);
    const relay = new Relay({ port, token: TOKEN });
    await until('panel', () => panel.state.ready);
    await relay.join();
    cleanups.push(() => relay.close());
    await until('tools', () => relay.tools != null);
    const pending = relay.call('click', {}, 'codex-mcp-client');
    await until('call', () => panel.of('call').length === 1);
    hub.close();
    const r = await pending;
    assert.equal(r.error, true);
    assert.match(r.text, /bridge this client went through stopped/);
  });
});
