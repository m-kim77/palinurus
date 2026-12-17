import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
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

export async function mcpClient(name: string, port: number, token: string): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BRIDGE],
    env: { ...getDefaultEnvironment(), PALINURUS_TOKEN: token, PALINURUS_PORT: String(port) },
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
