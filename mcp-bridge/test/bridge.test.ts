import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { WebSocket, WebSocketServer } from 'ws';
import { Bridge } from '../src/bridge.ts';
import { BRIDGE_BUILD, CLOSE, hubIsStale, makeProof, PROTOCOL_VERSION, randomHex, type CallResult, type WireTool } from '../src/protocol.ts';
import { JoinError, Relay } from '../src/relay.ts';
import { createMcpServer } from '../src/server.ts';

const TOKEN = randomHex(32);
const TOOLS: WireTool[] = [
  { name: 'get_page', description: 'Get the page', parameters: { type: 'object', properties: {} } },
  { name: 'click', description: 'Click', parameters: { type: 'object', properties: { ref: { type: 'integer' } }, required: ['ref'] } },
];
const FALLBACK: WireTool[] = [...TOOLS, { name: 'screenshot', description: 'Screenshot', parameters: { type: 'object', properties: {} } }];
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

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

interface Call {
  id: string;
  name: string;
  args: Record<string, unknown>;
  client?: string;
  session?: string;
}

/** A side panel as the extension does it (src/lib/bridge/link.ts), in Node. */
function fakePanel(port: number, opts: { token?: string; answer?: (c: Call) => CallResult | Promise<CallResult>; origin?: string } = {}) {
  const calls: Call[] = [];
  const cancels: string[] = [];
  const ends: string[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`, opts.origin ? { origin: opts.origin } : {});
  let expected = '';
  const state = { ready: false, closeCode: 0, unexpected: 0 };
  ws.on('unexpected-response', (_req, res) => {
    state.unexpected = res.statusCode ?? -1;
  });
  ws.on('error', () => {});
  ws.on('close', (code) => (state.closeCode = code));
  ws.on('message', async (data) => {
    const msg = JSON.parse(String(data));
    if (msg.type === 'hello') {
      const mine = randomHex();
      const token = opts.token ?? TOKEN;
      expected = await makeProof(TOKEN, 'hub', msg.nonce, mine);
      ws.send(JSON.stringify({ type: 'auth', role: 'panel', nonce: mine, proof: await makeProof(token, 'panel', msg.nonce, mine) }));
    } else if (msg.type === 'ready') {
      assert.equal(msg.proof, expected, 'the hub proves it has the token');
      state.ready = true;
      ws.send(JSON.stringify({ type: 'tools', tools: TOOLS }));
    } else if (msg.type === 'call') {
      calls.push(msg);
      const r = await (opts.answer ?? (() => ({ text: `did ${msg.name}` })))(msg);
      ws.send(JSON.stringify({ type: 'result', id: msg.id, ...r }));
    } else if (msg.type === 'cancel') cancels.push(msg.id);
    else if (msg.type === 'session-end') ends.push(msg.session);
  });
  cleanups.push(() => ws.terminate());
  return { ws, calls, cancels, ends, state };
}

function startBridge(port: number, token = TOKEN) {
  const bridge = new Bridge({ port, token, waitMs: 1500 });
  bridge.start();
  cleanups.push(() => bridge.close());
  return bridge;
}

async function mcpClient(bridge: Bridge, name: string) {
  const server = createMcpServer(bridge, FALLBACK, '0.0.0');
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name, version: '1.0.0' });
  const changed: number[] = [];
  client.setNotificationHandler((await import('@modelcontextprotocol/sdk/types.js')).ToolListChangedNotificationSchema, async () => {
    changed.push(Date.now());
  });
  await client.connect(b);
  cleanups.push(() => client.close());
  return { client, changed };
}

describe('hub', () => {
  it('runs a client call through the authenticated panel and returns text and images', async () => {
    const port = await freePort();
    const bridge = startBridge(port);
    await until('hub', () => bridge.role === 'hub');
    const { client, changed } = await mcpClient(bridge, 'claude-code');
    // Before a panel connects, the client sees the full fallback list.
    assert.deepEqual((await client.listTools()).tools.map((t) => t.name), ['get_page', 'click', 'screenshot']);
    const panel = fakePanel(port, { answer: (c) => ({ text: `clicked ${c.args.ref}`, images: [`data:image/png;base64,${PNG}`] }) });
    await until('panel', () => bridge.tools != null);
    await until('list_changed', () => changed.length > 0);
    assert.deepEqual((await client.listTools()).tools.map((t) => t.name), ['get_page', 'click']);
    const r = await client.callTool({ name: 'click', arguments: { ref: 7 } });
    assert.deepEqual(r.content, [
      { type: 'text', text: 'clicked 7' },
      { type: 'image', mimeType: 'image/png', data: PNG },
    ]);
    assert.equal(r.isError, undefined);
    assert.equal(panel.calls[0].client, 'claude-code');
    assert.match(panel.calls[0].session ?? '', /^[0-9a-f]{12}$/);
  });

  it('turns a declined action into an error that tells the client not to retry', async () => {
    const port = await freePort();
    const bridge = startBridge(port);
    await until('hub', () => bridge.role === 'hub');
    fakePanel(port, { answer: () => ({ text: 'The user declined "Pay now".', error: true, declined: true }) });
    await until('panel', () => bridge.tools != null);
    const { client } = await mcpClient(bridge, 'codex-mcp-client');
    const r = await client.callTool({ name: 'click', arguments: { ref: 1 } });
    assert.equal(r.isError, true);
    assert.match((r.content as { text: string }[])[0].text, /declined "Pay now"[\s\S]*Do not retry it/);
  });

  it('refuses a wrong token, a web page origin and a second panel', async () => {
    const port = await freePort();
    const bridge = startBridge(port);
    await until('hub', () => bridge.role === 'hub');
    const wrong = fakePanel(port, { token: randomHex(32) });
    await until('auth close', () => wrong.state.closeCode !== 0);
    assert.equal(wrong.state.closeCode, CLOSE.auth);
    assert.equal(wrong.calls.length, 0);
    const page = fakePanel(port, { origin: 'http://evil.test' });
    await until('403', () => page.state.unexpected !== 0);
    assert.equal(page.state.unexpected, 403);
    const first = fakePanel(port);
    await until('first panel', () => first.state.ready);
    const second = fakePanel(port);
    await until('busy close', () => second.state.closeCode !== 0);
    assert.equal(second.state.closeCode, CLOSE.busy);
    assert.equal(first.ws.readyState, WebSocket.OPEN);
  });

  it('tells the client to open the panel when none is connected', async () => {
    const port = await freePort();
    const bridge = startBridge(port);
    await until('hub', () => bridge.role === 'hub');
    const { client } = await mcpClient(bridge, 'claude-code');
    const r = await client.callTool({ name: 'get_page', arguments: {} });
    assert.equal(r.isError, true);
    assert.match((r.content as { text: string }[])[0].text, /open the Palinurus side panel/);
  });

  it('passes a cancelled call on to the panel', async () => {
    const port = await freePort();
    const bridge = startBridge(port);
    await until('hub', () => bridge.role === 'hub');
    const panel = fakePanel(port, { answer: () => new Promise(() => {}) });
    await until('panel', () => bridge.tools != null);
    const ctrl = new AbortController();
    const pending = bridge.call('click', { ref: 1 }, 'claude-code', ctrl.signal);
    await until('call', () => panel.calls.length === 1);
    ctrl.abort();
    assert.deepEqual(await pending, { text: 'Cancelled.', error: true });
    await until('cancel', () => panel.cancels.length === 1);
    assert.equal(panel.cancels[0], panel.calls[0].id);
  });
});

describe('the tool list follows the panel (delegate_task, delegate-task §3, §11.5)', () => {
  const DELEGATE = ['delegate_task', 'get_delegate_result', 'stop_delegate'];
  const delegateTool = (name: string): WireTool => ({ name, description: name, parameters: { type: 'object', properties: { run: { type: 'string' } } } });
  const WITH_DELEGATE: WireTool[] = [...TOOLS, ...DELEGATE.map(delegateTool)];
  const listed = async (client: Client) => (await client.listTools()).tools.map((t) => t.name);

  it('the shipped list for before a panel connects has no delegation tools', async () => {
    const shipped = JSON.parse(readFileSync(new URL('../src/tools.json', import.meta.url), 'utf8')) as WireTool[];
    assert.ok(shipped.length > 10);
    assert.deepEqual(shipped.map((t) => t.name).filter((n) => DELEGATE.includes(n)), []);
  });

  it('tells the hub and relay clients to list again when the panel adds or drops them, and falls back without them', async () => {
    const port = await freePort();
    const claude = startBridge(port);
    await until('hub', () => claude.role === 'hub');
    const codex = startBridge(port);
    await until('relay', () => codex.role === 'relay');
    const viaClaude = await mcpClient(claude, 'claude-code');
    const viaCodex = await mcpClient(codex, 'codex-mcp-client');
    const panel = fakePanel(port);
    await until('tools reach the relay', () => codex.tools != null);
    for (const c of [viaClaude, viaCodex]) assert.deepEqual(await listed(c.client), ['get_page', 'click']);

    // A connection is chosen for delegated work: the panel sends the longer list.
    let seen = [viaClaude.changed.length, viaCodex.changed.length];
    panel.ws.send(JSON.stringify({ type: 'tools', tools: WITH_DELEGATE }));
    await until('list_changed', () => viaClaude.changed.length > seen[0] && viaCodex.changed.length > seen[1]);
    for (const c of [viaClaude, viaCodex]) assert.deepEqual(await listed(c.client), ['get_page', 'click', ...DELEGATE]);
    const r = await viaCodex.client.callTool({ name: 'get_delegate_result', arguments: { run: 'd1' } });
    assert.equal((r.content as { text: string }[])[0].text, 'did get_delegate_result');

    // The last connection is unchosen and no run is kept: they go again.
    seen = [viaClaude.changed.length, viaCodex.changed.length];
    panel.ws.send(JSON.stringify({ type: 'tools', tools: TOOLS }));
    await until('list_changed', () => viaClaude.changed.length > seen[0] && viaCodex.changed.length > seen[1]);
    for (const c of [viaClaude, viaCodex]) assert.deepEqual(await listed(c.client), ['get_page', 'click']);

    // The panel goes: the offline list, which never has them.
    panel.ws.send(JSON.stringify({ type: 'tools', tools: WITH_DELEGATE }));
    await until('delegate offered', () => (claude.tools ?? []).length === WITH_DELEGATE.length);
    await listed(viaClaude.client);
    seen = [viaClaude.changed.length];
    panel.ws.terminate();
    await until('list_changed', () => viaClaude.changed.length > seen[0]);
    assert.deepEqual(await listed(viaClaude.client), FALLBACK.map((t) => t.name));
  });

  it('answers a result call while an action of the same client still waits in the panel', async () => {
    const port = await freePort();
    const bridge = startBridge(port);
    await until('hub', () => bridge.role === 'hub');
    let release = () => {};
    fakePanel(port, {
      answer: (c) => (c.name === 'click' ? new Promise((r) => (release = () => r({ text: 'clicked' }))) : { text: `did ${c.name}` }),
    });
    await until('panel', () => bridge.tools != null);
    const { client } = await mcpClient(bridge, 'claude-code');
    const click = client.callTool({ name: 'click', arguments: { ref: 1 } });
    const r = await client.callTool({ name: 'get_delegate_result', arguments: { run: 'd1' } });
    assert.equal((r.content as { text: string }[])[0].text, 'did get_delegate_result');
    release();
    assert.equal(((await click).content as { text: string }[])[0].text, 'clicked');
  });
});

describe('several clients on one port', () => {
  it('the second bridge relays through the first, and takes over when the first exits', async () => {
    const port = await freePort();
    const claude = startBridge(port);
    await until('hub', () => claude.role === 'hub');
    const codex = startBridge(port);
    await until('relay', () => codex.role === 'relay');
    const panel = fakePanel(port);
    await until('tools reach the relay', () => codex.tools != null);
    const viaCodex = await mcpClient(codex, 'codex-mcp-client');
    const viaClaude = await mcpClient(claude, 'claude-code');
    const [a, b] = await Promise.all([
      viaCodex.client.callTool({ name: 'get_page', arguments: {} }),
      viaClaude.client.callTool({ name: 'click', arguments: { ref: 3 } }),
    ]);
    assert.equal((a.content as { text: string }[])[0].text, 'did get_page');
    assert.equal((b.content as { text: string }[])[0].text, 'did click');
    const byClient = new Map(panel.calls.map((c) => [c.client, c.session]));
    assert.deepEqual([...byClient.keys()].sort(), ['claude-code', 'codex-mcp-client']);
    assert.notEqual(byClient.get('claude-code'), byClient.get('codex-mcp-client'), 'each client is its own session');

    // Claude Code exits: Codex's bridge becomes the hub and the panel reconnects to it.
    claude.close();
    await until('takeover', () => codex.role === 'hub');
    await until('old panel socket closed', () => panel.ws.readyState === WebSocket.CLOSED);
    const again = fakePanel(port);
    await until('panel on the new hub', () => again.state.ready && codex.tools != null);
    const c = await viaCodex.client.callTool({ name: 'get_page', arguments: {} });
    assert.equal((c.content as { text: string }[])[0].text, 'did get_page');
  });

  it('tells the panel when a relayed client leaves, so the state kept for it can go', async () => {
    const port = await freePort();
    const claude = startBridge(port);
    await until('hub', () => claude.role === 'hub');
    const codex = startBridge(port);
    await until('relay', () => codex.role === 'relay');
    const panel = fakePanel(port);
    await until('tools reach the relay', () => codex.tools != null);
    const viaCodex = await mcpClient(codex, 'codex-mcp-client');
    await viaCodex.client.callTool({ name: 'get_page', arguments: {} });
    const session = panel.calls[0].session;
    assert.ok(session);
    codex.close();
    await until('session-end', () => panel.ends.length > 0);
    assert.deepEqual(panel.ends, [session]);
    assert.equal(claude.role, 'hub', 'the hub and its own client stay');
  });

  it('a bridge with another token cannot join, and says why', async () => {
    const port = await freePort();
    const hub = startBridge(port);
    await until('hub', () => hub.role === 'hub');
    const stray = startBridge(port, randomHex(32));
    await until('problem', () => /different token/.test(stray.problem));
    assert.equal(stray.role, null);
    const r = await stray.call('get_page', {}, 'codex-mcp-client');
    assert.equal(r.error, true);
    assert.match(r.text, /different token/);
  });

  it('a program on the port that cannot prove the token gets nothing', async () => {
    const port = await freePort();
    // Plays the hub but does not know the token.
    const wss = new WebSocketServer({ port, host: '127.0.0.1' });
    cleanups.push(() => new Promise((r) => wss.close(r)));
    const got: unknown[] = [];
    wss.on('connection', (ws) => {
      ws.send(JSON.stringify({ type: 'hello', v: 1, nonce: randomHex() }));
      ws.on('message', (d) => {
        got.push(JSON.parse(String(d)));
        ws.send(JSON.stringify({ type: 'ready', proof: randomHex(32) }));
      });
    });
    const relay = new Relay({ port, token: TOKEN });
    await assert.rejects(relay.join(), (e: unknown) => e instanceof JoinError && e.kind === 'auth');
    // It saw a proof bound to its own nonce, never the token.
    assert.equal(JSON.stringify(got).includes(TOKEN), false);
  });

  it('an unrelated program on the port is reported, not joined', async () => {
    const port = await freePort();
    const other = createServer((_q, s) => s.end('hello'));
    await new Promise<void>((r) => other.listen(port, '127.0.0.1', r));
    cleanups.push(() => new Promise((r) => other.close(r)));
    const bridge = startBridge(port);
    await until('problem', () => /not a Palinurus bridge/.test(bridge.problem));
    assert.equal(bridge.role, null);
  });

  it('without a token it starts but every call says how to set it', async () => {
    const bridge = startBridge(await freePort(), '');
    const r = await bridge.call('get_page', {}, 'claude-code');
    assert.equal(r.error, true);
    assert.match(r.text, /PALINURUS_TOKEN is not set/);
  });
});

/** A hub of the build before this change: no caps, no build, and no idea of `handover`. */
function oldHub(port: number) {
  const wss = new WebSocketServer({ port, host: '127.0.0.1' });
  cleanups.push(() => new Promise((r) => wss.close(r)));
  const got: Record<string, unknown>[] = [];
  wss.on('connection', (ws) => {
    const nonce = randomHex();
    ws.send(JSON.stringify({ type: 'hello', v: 1, nonce }));
    ws.on('message', async (d) => {
      const msg = JSON.parse(String(d));
      got.push(msg);
      if (msg.type === 'auth') ws.send(JSON.stringify({ type: 'ready', proof: await makeProof(TOKEN, 'hub', nonce, msg.nonce), session: randomHex(6) }));
    });
  });
  return { wss, got };
}

/** The first `hello` a hub sends, read raw. */
function helloOf(port: number): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
    ws.on('error', reject);
    ws.on('message', (d) => {
      resolve(JSON.parse(String(d)));
      ws.terminate();
    });
  });
}

describe('hub identity and handover', () => {
  it('hello carries caps, build and pid, and keeps protocol 1', async () => {
    const port = await freePort();
    const hub = startBridge(port);
    await until('hub', () => hub.role === 'hub');
    const hello = await helloOf(port);
    assert.equal(hello.v, PROTOCOL_VERSION);
    assert.deepEqual(hello.caps, ['lane-proof', 'handover']);
    assert.equal(hello.build, BRIDGE_BUILD);
    assert.equal(hello.pid, process.pid);
  });

  it('a relay reads what an old hub lacks: no caps, no build', async () => {
    const port = await freePort();
    oldHub(port);
    const lines: string[] = [];
    const relay = new Relay({ port, token: TOKEN, log: (m) => lines.push(m) });
    await relay.join();
    cleanups.push(() => relay.close());
    assert.deepEqual(relay.hub.caps, []);
    assert.equal(relay.hub.build, undefined);
    assert.equal(hubIsStale(relay.hub), true);
  });

  it('a relay that finds an old hub without handover logs it and sends nothing else', async () => {
    const port = await freePort();
    const old = oldHub(port);
    const lines: string[] = [];
    const relay = new Relay({ port, token: TOKEN, log: (m) => lines.push(m) });
    await relay.join();
    cleanups.push(() => relay.close());
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(lines.some((l) => /cannot hand over/.test(l) && /Restart/.test(l)), lines.join('|'));
    assert.equal(old.got.some((m) => m.type === 'handover'), false);
    assert.equal(relay.tools, null);
  });

  it('a newer bridge takes the hub, and the old process still gets its calls through as a relay', async () => {
    const port = await freePort();
    const old = new Bridge({ port, token: TOKEN, waitMs: 3000, build: BRIDGE_BUILD });
    old.start();
    cleanups.push(() => old.close());
    await until('old hub', () => old.role === 'hub');
    const panel = fakePanel(port);
    await until('panel ready', () => old.tools != null);
    const viaOld = await mcpClient(old, 'codex-mcp-client');

    const fresh = new Bridge({ port, token: TOKEN, waitMs: 3000, build: BRIDGE_BUILD + 1 });
    fresh.start();
    cleanups.push(() => fresh.close());
    await until('the newer bridge is the hub', () => fresh.role === 'hub');
    await until('the old one rejoined as a relay', () => old.role === 'relay');
    await until('old panel socket closed', () => panel.ws.readyState === WebSocket.CLOSED);
    const again = fakePanel(port);
    await until('panel on the new hub', () => again.state.ready && old.tools != null);

    const r = await viaOld.client.callTool({ name: 'get_page', arguments: {} });
    assert.equal((r.content as { text: string }[])[0].text, 'did get_page');
    assert.equal(again.calls.length, 1, 'the call went through the new hub to the panel');
    const hello = await helloOf(port);
    assert.equal(hello.build, BRIDGE_BUILD + 1);
  });

  it('equal builds do not hand over', async () => {
    const port = await freePort();
    const first = startBridge(port);
    await until('hub', () => first.role === 'hub');
    const second = startBridge(port);
    await until('relay', () => second.role === 'relay');
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(first.role, 'hub');
    assert.equal(second.role, 'relay');
  });

  it('an older relay never takes the hub, and a handover request of an equal or lower build is ignored', async () => {
    const port = await freePort();
    const hub = new Bridge({ port, token: TOKEN, build: BRIDGE_BUILD + 1 });
    hub.start();
    cleanups.push(() => hub.close());
    await until('hub', () => hub.role === 'hub');
    const older = new Bridge({ port, token: TOKEN, build: BRIDGE_BUILD });
    older.start();
    cleanups.push(() => older.close());
    await until('relay', () => older.role === 'relay');
    // A relay that asks anyway, with an equal build: nothing happens.
    const relay = new Relay({ port, token: TOKEN, build: BRIDGE_BUILD + 1 });
    await relay.join();
    cleanups.push(() => relay.close());
    const ws = (relay as unknown as { ws: WebSocket }).ws;
    ws.send(JSON.stringify({ type: 'handover', build: BRIDGE_BUILD + 1 }));
    ws.send(JSON.stringify({ type: 'handover', build: 'x' }));
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(hub.role, 'hub');
    assert.equal(older.role, 'relay');
  });
});
