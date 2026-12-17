// Run by TestBridgeInterop from helper/. Exercise real stdio servers and
// use raw WebSockets for fields that MCP deliberately does not expose.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';
import { makeProof, randomHex, SESSION_PROOF_CAP, verifySessionAnswer } from '../../mcp-bridge/src/protocol.ts';
import { NOT_CONNECTED } from '../../mcp-bridge/src/hub.ts';

const token = randomHex(32);
const tools = [
  { name: 'get_page', description: 'Read', parameters: { type: 'object' }, x_future: 'kept' },
  { name: 'click', description: 'Click', parameters: { type: 'object' } },
];
const call = { type: 'call', id: 'r-1', name: 'click', args: { ref: 7 }, client: 'codex-mcp-client' };

async function freePort() {
  const s = createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address();
  s.close();
  await once(s, 'close');
  return port;
}

async function until(what, fn, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for ' + what);
    await sleep(10);
  }
}

function start(t, impl, port, { tok = token } = {}) {
  const go = impl === 'Go';
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('PALINURUS_')));
  const child = spawn(go ? process.env.PALINURUS_TEST_BINARY : process.execPath,
    go ? ['-test.run=^TestMCPProcess$'] : ['../mcp-bridge/src/index.ts'], {
      env: { ...env, PALINURUS_PORT: String(port), PALINURUS_TOKEN: tok,
        PALINURUS_SESSION_ID: 'terminal', PALINURUS_TEST_MCP: '1', GORACE: 'atexit_sleep_ms=0' },
    });
  const exit = once(child, 'exit');
  const replies = new Map();
  const roles = [];
  let log = '';
  child.stderr.on('data', data => { log += data; });
  createInterface({ input: child.stderr }).on('line', line => {
    if (line.endsWith('(hub)')) roles.push('hub');
    if (line.endsWith('(relay)')) roles.push('relay');
  });
  createInterface({ input: child.stdout }).on('line', line => {
    const m = JSON.parse(line);
    if (m.id !== undefined) replies.set(m.id, m);
  });
  t.after(async () => {
    if (child.exitCode == null && !child.signalCode) child.stdin.end();
    await exit;
    assert.doesNotMatch(log, /DATA RACE|panic:|fatal error:/);
    if (child.signalCode !== 'SIGKILL') assert.equal(child.exitCode, 0, log);
  });
  const send = (id, method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  async function result(id) {
    await until(impl + ' response ' + id, () => replies.has(id));
    const m = replies.get(id);
    assert.equal(m.error, undefined, JSON.stringify(m.error));
    return m.result;
  }
  async function init(role) {
    await until(impl + ' ' + role, () => roles[0] === role);
    send(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: call.client, version: '1' } });
    assert.equal((await result(1)).serverInfo.name, 'palinurus');
    send(undefined, 'notifications/initialized', {});
  }
  return { init, roles, send, result, replies, exit, log: () => log,
    end: () => child.stdin.end(), call: id => send(id, 'tools/call', { name: 'click', arguments: call.args }),
    kill: async () => { child.kill('SIGKILL'); await exit; } };
}

async function peer(t, port, role, { key = token, bad, close, origin, caps } = {}) {
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/', { origin });
  const queue = [];
  const send = m => ws.send(JSON.stringify(m));
  ws.on('message', data => queue.push(JSON.parse(String(data))));
  ws.on('error', () => {});
  let code;
  ws.on('close', c => { code = c; });
  t.after(() => ws.terminate());
  async function next(type) {
    await until(role + ' ' + type, () => queue.length || code);
    const m = queue.shift();
    assert.equal(m?.type, type, JSON.stringify({ m, code }));
    return m;
  }
  if (origin === 'http://evil.test') {
    const [,res] = await once(ws, 'unexpected-response');
    assert.equal(res.statusCode, 403);
    res.destroy();
    return;
  }
  const hello = await next('hello');
  assert.equal(hello.v, 1);
  assert.match(hello.nonce, /^[a-f0-9]{16,128}$/);
  const nonce = randomHex();
  send(bad ?? { type: 'auth', role, nonce, proof: await makeProof(key, role, hello.nonce, nonce), ...(caps ? { caps } : {}) });
  const closed = async expected => {
    await until('close', () => code);
    if (expected) assert.equal(code, expected);
  };
  if (close) {
    await closed(close);
    assert.deepEqual(queue, []);
    return;
  }
  assert.equal((await next('ready')).proof, await makeProof(token, 'hub', hello.nonce, nonce));
  return { ws, next, send, closed, queue };
}

async function panel(t, port, caps) {
  const p = await peer(t, port, 'panel', { origin: 'chrome-extension://fixture', caps });
  p.send({ type: 'tools', tools });
  return p;
}

for (const [hub, relay] of [['Go', 'Node'], ['Node', 'Go']]) {
  const label = hub + ' Hub + ' + relay + ' Relay';
  test(label + ' | C1–C6, C8–C17 raw peers', { timeout: 30000 }, async t => {
    const port = await freePort();
    const h = start(t, hub, port);
    await h.init('hub');
    const r = await peer(t, port, 'relay');
    assert.equal((await r.next('tools')).tools, null);
    for (const role of ['relay', 'panel']) await peer(t, port, role, { key: randomHex(32), close: 4001 });
    for (const bad of [call, { type: 'auth', role: 'admin', nonce: randomHex() },
      { type: 'auth', role: 'relay', nonce: 'xyz' }]) await peer(t, port, 'relay', { bad, close: 4004 });
    await peer(t, port, 'panel', { origin: 'http://evil.test' });
    r.send(call);
    assert.deepEqual(await r.next('result'), { type: 'result', id: call.id, text: NOT_CONNECTED, error: true });
    const invalid = await peer(t, port, 'panel');
    invalid.send({ type: 'tools', tools: [{ name: 1 }] });
    await invalid.closed(4004);
    assert.equal((await r.next('tools')).tools, null);
    const p = await panel(t, port);
    assert.deepEqual((await r.next('tools')).tools, tools);
    await peer(t, port, 'panel', { close: 4002 });
    const extras = { session_id: 'S', client_label: 'Codex · Move', request_id: 'R', future: { n: 1 } };
    r.send({ ...call, session: 'forged', ...extras });
    const a = await p.next('call');
    assert.notEqual(a.id, call.id);
    assert.match(a.session, /^[a-f0-9]{12}$/);
    assert.deepEqual(a, { ...call, ...extras, session: a.session, id: a.id });
    const response = { type: 'result', text: 'no', request_id: 'R', future: [1, 2], images: ['data:image/png;base64,AA=='], declined: true, error: true };
    p.send({ ...response, id: a.id });
    assert.deepEqual(await r.next('result'), { ...response, id: call.id });
    r.send(call);
    const b = await p.next('call');
    assert.equal(b.session, a.session);
    assert.notEqual(b.id, a.id);
    const r2 = await peer(t, port, 'relay');
    assert.deepEqual((await r2.next('tools')).tools, tools);
    r2.send(call);
    const c = await p.next('call');
    assert.notEqual(b.session, c.session);
    p.send({ type: 'result', id: c.id, text: 'second' });
    assert.equal((await r2.next('result')).text, 'second');
    r.send({ type: 'cancel', id: call.id });
    assert.equal((await p.next('cancel')).id, b.id);
    assert.deepEqual(await r.next('result'), { type: 'result', id: call.id, error: true, text: 'Cancelled.' });
    r2.send(call);
    const d = await p.next('call');
    r2.ws.close();
    assert.equal((await p.next('cancel')).id, d.id);
    assert.equal((await p.next('session-end')).session, d.session);
    r.send(call);
    await p.next('call');
    p.ws.close();
    const left = await r.next('result');
    assert.equal(left.error, true);
    assert.match(left.text, /side panel disconnected during this call/);
    assert.equal((await r.next('tools')).tools, null);
  });

  test(label + ' | C7 version refusal at ' + relay + ' Relay', async t => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    t.after(() => server.close());
    let sentAuth = false;
    server.on('connection', ws => {
      ws.on('message', () => { sentAuth = true; });
      ws.send(JSON.stringify({ type: 'hello', nonce: randomHex(), v: 2 }));
    });
    const r = start(t, relay, server.address().port);
    await until('version refusal', () => r.log().includes('speaks protocol 2'));
    assert.equal(sentAuth, false);
  });

  test(label + ' | C18 single relay after hub stdin closes', { timeout: 15000 }, async t => {
    const port = await freePort();
    const h = start(t, hub, port);
    await h.init('hub');
    const r = start(t, relay, port);
    await r.init('relay');
    const first = await panel(t, port);
    r.call(2);
    const a = await first.next('call');
    first.send({ type: 'result', id: a.id, text: 'first' });
    assert.equal((await r.result(2)).content[0].text, 'first');
    h.end();
    await h.exit;
    await first.closed();
    await until('new hub', () => r.roles.at(-1) === 'hub');
    const second = await panel(t, port);
    r.call(3);
    const b = await second.next('call');
    assert.notEqual(b.session, a.session);
    second.send({ type: 'result', id: b.id, text: 'back' });
    assert.equal((await r.result(3)).content[0].text, 'back');
  });

  test(label + ' | mixed stdio, C8, C10–C13, C15–C20', { timeout: 40000 }, async t => {
    const port = await freePort();
    const h = start(t, hub, port);
    await h.init('hub');
    const relays = Array.from({ length: 3 }, () => start(t, relay, port));
    await Promise.all(relays.map(r => r.init('relay')));
    const [r1, r2, r3] = relays;
    let p = await panel(t, port);
    let seq = 10;
    async function checkList(r) {
      const deadline = Date.now() + 4000;
      for (;;) {
        const id = ++seq;
        r.send(id, 'tools/list', {});
        const list = (await r.result(id)).tools;
        if (list.length === tools.length) {
          assert.deepEqual(list.map(x => x.name), ['get_page', 'click']);
          assert.equal(list[0].inputSchema.type, 'object');
          return;
        }
        assert.ok(Date.now() < deadline, 'panel list did not arrive');
        await sleep(10);
      }
    }
    await Promise.all([h, ...relays].map(checkList));
    r1.call(101);
    const a = await p.next('call');
    assert.equal(a.client, call.client);
    assert.deepEqual(a.args, call.args);
    if (relay === 'Go') {
      assert.equal(a.session_id, 'terminal');
      assert.equal(a.client_label, 'Codex');
    }
    r2.call(101);
    const b = await p.next('call');
    assert.notEqual(a.session, b.session);
    p.send({ type: 'result', id: b.id, text: 'no', error: true, declined: true, images: ['data:image/png;base64,AA=='], request_id: 'req' });
    const result = await r2.result(101);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Do not retry/);
    assert.equal(result.content[1].data, 'AA==');
    if (relay === 'Go') assert.equal(result._meta.request_id, 'req');
    assert.equal(r1.replies.has(101), false);
    r1.send(undefined, 'notifications/cancelled', { requestId: 101, reason: 'test' });
    assert.equal((await p.next('cancel')).id, a.id);
    r1.call(102);
    const c = await p.next('call');
    assert.equal(c.session, a.session);
    p.ws.close();
    assert.match((await r1.result(102)).content[0].text, /side panel disconnected during this call/);
    p = await panel(t, port);
    await checkList(r1);
    r3.call(103);
    const pending = await p.next('call');
    await r3.kill();
    assert.equal((await p.next('cancel')).id, pending.id);
    assert.equal((await p.next('session-end')).session, pending.session);
    relays[2] = start(t, relay, port);
    await relays[2].init('relay');
    r1.call(104);
    await p.next('call');
    await h.kill();
    await p.closed();
    const lost = await r1.result(104);
    assert.equal(lost.isError, true);
    assert.match(lost.content[0].text, /bridge this client went through stopped/);
    await until('one new hub and two rejoined relays', () => relays.every(r => r.roles.length >= 2), 10000);
    assert.deepEqual(relays.map(r => r.roles.at(-1)).sort(), ['hub', 'relay', 'relay']);
    p = await panel(t, port);
    for (const r of relays) {
      await checkList(r);
      r.call(105);
      const m = await p.next('call');
      p.send({ type: 'result', id: m.id, text: 'back' });
      assert.equal((await r.result(105)).content[0].text, 'back');
    }
  });

  test(label + ' | wrong token and impostor hub refused by ' + relay + ' Relay', { timeout: 20000 }, async t => {
    const port = await freePort();
    const h = start(t, hub, port);
    await h.init('hub');
    const badRelay = start(t, relay, port, { tok: randomHex(32) });
    await until('different token log', () => /different token/i.test(badRelay.log()), 8000);
    assert.deepEqual(badRelay.roles, []);

    const fake = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(fake, 'listening');
    t.after(() => fake.close());
    fake.on('connection', ws => {
      ws.send(JSON.stringify({ type: 'hello', v: 1, nonce: randomHex() }));
      ws.on('message', () => {
        ws.send(JSON.stringify({ type: 'ready', proof: '0'.repeat(64) }));
      });
    });
    const r = start(t, relay, fake.address().port);
    await until('impostor proof refusal', () => /prove/i.test(r.log()), 8000);
    assert.deepEqual(r.roles, []);
  });
}

for (const [hub, relay] of [['Go', 'Node'], ['Node', 'Go']]) {
  test(hub + ' Hub + ' + relay + ' Relay | session proof: register, challenge, answer, drop and end', { timeout: 30000 }, async t => {
    const port = await freePort();
    const h = start(t, hub, port);
    await h.init('hub');
    const r = start(t, relay, port);
    await r.init('relay');
    const p = await panel(t, port, [SESSION_PROOF_CAP]);
    const own = await p.next('register');
    const relayed = await p.next('register');
    assert.notEqual(own.session, relayed.session);
    assert.notEqual(own.key, relayed.key);
    for (const reg of [own, relayed]) {
      const nonce = randomHex();
      p.send({ type: 'challenge', session: reg.session, nonce });
      const a = await p.next('answer');
      assert.equal(a.session, reg.session);
      assert.equal(await verifySessionAnswer(reg.key, nonce, reg.session, a.signature), true);
      assert.equal(await verifySessionAnswer(reg.key, nonce, own === reg ? relayed.session : own.session, a.signature), false);
    }
    // The relay's process ends cleanly: bye, so its session ends at once.
    r.end();
    await r.exit;
    assert.equal((await p.next('session-end')).session, relayed.session);
    // A raw relay that drops is a drop, not an end.
    const raw = await peer(t, port, 'relay');
    await raw.next('tools');
    raw.send({ type: 'call', id: 'x', name: 'click', args: {} });
    const c = await p.next('call');
    raw.ws.terminate();
    assert.equal((await p.next('cancel')).id, c.id);
    assert.equal((await p.next('session-drop')).session, c.session);
    // The hub's process ends cleanly: its own session ends before the socket closes.
    h.end();
    assert.equal((await p.next('session-end')).session, own.session);
    await p.closed();
  });
}

test('Go Hub direct call includes session_id and client_label; mixed Node+Go relay succession', { timeout: 30000 }, async t => {
  const port = await freePort();
  const h = start(t, 'Go', port);
  await h.init('hub');
  const nodeRelay = start(t, 'Node', port);
  const goRelay = start(t, 'Go', port);
  await Promise.all([nodeRelay.init('relay'), goRelay.init('relay')]);

  let p = await panel(t, port);
  // Direct call on Go Hub itself must include session_id and client_label.
  h.call(201);
  const direct = await p.next('call');
  assert.equal(direct.client, call.client);
  assert.equal(direct.session_id, 'terminal');
  assert.equal(direct.client_label, 'Codex');
  p.send({ type: 'result', id: direct.id, text: 'direct-ok' });
  assert.equal((await h.result(201)).content[0].text, 'direct-ok');

  // Kill Go Hub with one Node relay and one Go relay competing for succession.
  await h.kill();
  await p.closed();
  const survivors = [nodeRelay, goRelay];
  await until('mixed succession settled', () => survivors.every(r => r.roles.length >= 2), 10000);
  assert.deepEqual(survivors.map(r => r.roles.at(-1)).sort(), ['hub', 'relay']);

  p = await panel(t, port);
  let id = 300;
  for (const r of survivors) {
    // Wait until tools list propagates to each survivor.
    const deadline = Date.now() + 4000;
    for (;;) {
      const listId = ++id;
      r.send(listId, 'tools/list', {});
      const list = (await r.result(listId)).tools;
      if (list.length === tools.length) break;
      assert.ok(Date.now() < deadline, 'panel list did not arrive after mixed succession');
      await sleep(10);
    }
    const callId = ++id;
    r.call(callId);
    const m = await p.next('call');
    p.send({ type: 'result', id: m.id, text: 'mixed-ok' });
    assert.equal((await r.result(callId)).content[0].text, 'mixed-ok');
  }
});
