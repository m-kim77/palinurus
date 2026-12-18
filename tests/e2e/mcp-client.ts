import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// The MCP path end to end: real bridge processes on stdio (as Claude Code and Codex start them).
const BRIDGE = join(import.meta.dirname, '../../mcp-bridge/src/index.ts');

export async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}

/** What each bridge process wrote to stderr so far (its log: hub or relay, reconnects). */
const logs = new WeakMap<Client, string[]>();

export async function mcpClient(name: string, port: number, token: string): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BRIDGE],
    env: { ...getDefaultEnvironment(), PALINURUS_TOKEN: token, PALINURUS_PORT: String(port) },
    stderr: 'pipe',
  });
  const client = new Client({ name, version: '1.0.0' });
  const log: string[] = [];
  transport.stderr?.on('data', (d: Buffer) => log.push(d.toString()));
  logs.set(client, log);
  await client.connect(transport);
  return client;
}

/** The bridge's log so far. */
export const logOf = (client: Client): string => (logs.get(client) ?? []).join('');

/**
 * What the helper does for a CLI session: a private pal-s-<pid>-* folder (the test process is the
 * "helper", an ancestor of the MCP server) whose m folder holds the session's proof secret. Returns the
 * folder, to name in PALINURUS_SESSION_DIR; the secret is never put in the environment.
 */
function sessionFolder(secret: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'pw-session-'));
  const root = join(parent, `pal-s-${process.pid}-abcdef`);
  mkdirSync(join(root, 'm'), { recursive: true, mode: 0o700 });
  writeFileSync(join(root, 'm', 'session-secret'), secret, { mode: 0o600 });
  process.once('exit', () => rmSync(parent, { recursive: true, force: true }));
  return root;
}

/**
 * The helper's own MCP server (`palinurus mcp`), as the panel terminal starts it for its CLI: its
 * calls carry the terminal session's id (PALINURUS_SESSION_ID), and it proves the session with the
 * secret in its private folder. Without a `secret` it has none (an older MCP server, or a program that
 * only names the id).
 */
export async function helperMcpClient(name: string, port: number, token: string, sessionId: string, secret?: string): Promise<Client> {
  const transport = new StdioClientTransport({
    command: 'go',
    args: ['run', '.', 'mcp'],
    cwd: join(import.meta.dirname, '../../helper'),
    env: {
      ...getDefaultEnvironment(),
      PALINURUS_TOKEN: token,
      PALINURUS_PORT: String(port),
      PALINURUS_SESSION_ID: sessionId,
      ...(secret ? { PALINURUS_SESSION_DIR: sessionFolder(secret) } : {}),
    },
    stderr: 'pipe',
  });
  const client = new Client({ name, version: '1.0.0' });
  await client.connect(transport);
  return client;
}

/** The bridge process behind a client (to pause it, as a frozen or sleeping machine would). */
export function pidOf(client: Client): number {
  const pid = (client.transport as StdioClientTransport | undefined)?.pid;
  if (pid == null) throw new Error('The bridge process is not running.');
  return pid;
}

export type Content = { type: string; text?: string; data?: string; mimeType?: string }[];
export const textOf = (r: { content?: unknown }): string => ((r.content as Content)[0]?.text ?? '') as string;
