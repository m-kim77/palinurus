#!/usr/bin/env node
// Fake AI CLI for tests/e2e/terminal-native.spec.ts. Only the helper built with `-tags e2e` can start it.
// argv: <mcp env file> <control dir> <helper binary>. Commands come from the PTY (typed in the panel) or,
// while the panel is closed, as lines appended to <control dir>/cmd:
//   say <text>   prints ECHO:<text>          size    prints SIZE:<rows> <cols> from `stty size`
//   mark <text>  prints MARK:<text>          tick    prints TICK:<n> on one line every 400 ms
//   mcp <tool>   calls the tool through `palinurus-helper mcp` (the MCP side M), like an AI CLI would
//   resume [id]  calls wait_user for the last waiting request (or <id>)
//   flood        prints SEQ:<n> on a new line every 40 ms until `calm`
import { execFileSync, spawn } from 'node:child_process';
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

const [envFile, ctlDir, helper] = process.argv.slice(2);
const mcpEnv = JSON.parse(readFileSync(envFile, 'utf8'));

const line = (text) => process.stdout.write(`\r\x1b[2K${text}\n`);
const snippet = (text) => text.replace(/\s+/g, ' ').slice(0, 40);

let mcp = null;
let nextId = 1;
const pending = new Map();
let lastWaitId = '';

function startMcp() {
  if (mcp) return mcp;
  const child = spawn(helper, ['mcp'], {
    env: { ...process.env, ...mcpEnv },
    stdio: ['pipe', 'pipe', openSync(join(ctlDir, 'mcp.stderr'), 'a')],
  });
  createInterface({ input: child.stdout }).on('line', (raw) => {
    const msg = JSON.parse(raw);
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
  });
  const send = (message) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const rpc = (method, params) => new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    send({ id, method, params });
  });
  const ready = rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fake-cli', version: '1' } })
    .then(() => send({ method: 'notifications/initialized' }));
  mcp = { rpc, ready };
  return mcp;
}

async function callTool(name, args) {
  const client = startMcp();
  await client.ready;
  const reply = await client.rpc('tools/call', { name, arguments: args });
  return reply.error ? `error ${reply.error.message}` : (reply.result?.content?.[0]?.text ?? '');
}

let tickTimer = null;
let floodTimer = null;
let floodCount = 0;
async function run(input) {
  const [command, ...rest] = input.trim().split(/\s+/);
  const arg = rest.join(' ');
  switch (command) {
    case 'say': return line(`ECHO:${arg}`);
    case 'mark': return line(`MARK:${arg}`);
    case 'size': return line(`SIZE:${execFileSync('stty', ['size'], { stdio: ['inherit', 'pipe', 'inherit'] }).toString().trim()}`);
    case 'tick': {
      let n = 0;
      tickTimer ??= setInterval(() => process.stdout.write(`\r\x1b[2KTICK:${++n}`), 400);
      return;
    }
    case 'flood': {
      floodTimer ??= setInterval(() => line(`SEQ:${++floodCount}`), 40);
      return;
    }
    case 'calm': {
      clearInterval(floodTimer);
      floodTimer = null;
      return line(`CALM:${floodCount}`);
    }
    case 'mcp': {
      const text = await callTool(arg, {});
      line(`MCP:${arg}:${snippet(text)}`);
      const id = /request_id\\?":\\?"([^"\\]+)/.exec(text)?.[1];
      if (id) {
        lastWaitId = id;
        line(`WAITING:${id}`);
      }
      return;
    }
    case 'resume': return line(`RESUMED:${snippet(await callTool('wait_user', { request_id: arg || lastWaitId }))}`);
    case 'exit': return process.exit(0);
  }
}

const handle = (input) => { if (input.trim()) run(input).catch((err) => line(`FAIL:${snippet(String(err))}`)); };
createInterface({ input: process.stdin, terminal: false }).on('line', handle);

// Trigger file: works while no panel is attached.
const cmdFile = join(ctlDir, 'cmd');
let offset = 0;
setInterval(() => {
  let size;
  try { size = statSync(cmdFile).size; } catch { return; }
  if (size <= offset) return;
  const fd = openSync(cmdFile, 'r');
  const buf = Buffer.alloc(size - offset);
  readSync(fd, buf, 0, buf.length, offset);
  closeSync(fd);
  offset = size;
  buf.toString().split('\n').forEach(handle);
}, 100);

line('FAKE-CLI-READY');
