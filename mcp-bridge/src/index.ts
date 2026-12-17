#!/usr/bin/env node
/**
 * Palinurus MCP bridge: an MCP server on stdio (one per client: Claude Code, Codex, …) that
 * passes tool calls to the Palinurus side panel over a token-authenticated WebSocket on
 * 127.0.0.1. Settings come from the environment:
 *   PALINURUS_TOKEN  the pairing token shown in the side panel (Settings → MCP connection); required
 *   PALINURUS_PORT   the port set there (default 18741)
 */
import { readFileSync } from 'node:fs';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Bridge } from './bridge.ts';
import { DEFAULT_PORT, type WireTool } from './protocol.ts';
import { createMcpServer } from './server.ts';

const log = (msg: string) => process.stderr.write(`[palinurus-mcp] ${msg}\n`);

const rawPort = process.env.PALINURUS_PORT?.trim();
let port = DEFAULT_PORT;
if (rawPort) {
  const n = Number(rawPort);
  if (Number.isInteger(n) && n >= 1024 && n <= 65535) port = n;
  else log(`PALINURUS_PORT=${rawPort} is not a port between 1024 and 65535; using ${DEFAULT_PORT}.`);
}
const token = (process.env.PALINURUS_TOKEN ?? '').trim();

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
/** The full tool list, offered until the side panel connects and sends its own (see tests/unit/bridge.test.ts). */
const fallback = JSON.parse(readFileSync(new URL('./tools.json', import.meta.url), 'utf8')) as WireTool[];

const bridge = new Bridge({ port, token, log });
bridge.start();
const server = createMcpServer(bridge, fallback, pkg.version);

let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  // Frees the port at once, so a relay of another client takes over as the hub. The panel hears the
  // session ended (a clean exit, not a drop); the wait for that message to leave is short and bounded.
  const exit = () => process.exit(0);
  setTimeout(exit, 1000).unref();
  void bridge.close().finally(exit);
};
// The client closes our stdin when it exits.
process.stdin.on('end', stop);
process.stdin.on('close', stop);
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
server.onclose = stop;

await server.connect(new StdioServerTransport());
