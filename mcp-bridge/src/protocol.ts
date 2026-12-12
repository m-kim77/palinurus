/**
 * The wire protocol between the bridge and the Palinurus side panel, and between bridges.
 *
 * Shared by both sides: the bridge imports it as ./protocol.ts (Node strips the types), the
 * extension imports it from its source tree. So it has no imports and uses only Web APIs
 * (crypto.subtle, TextEncoder) that Chrome and Node both have.
 *
 * One bridge process per MCP client (Claude Code, Codex, …). The first one listens on
 * 127.0.0.1:<port> and is the hub; the side panel connects to it. Bridges started later find the
 * port taken and join the hub as relays, so several clients share one port and one panel. When
 * the hub exits, a relay takes its place and the panel reconnects to it.
 *
 * Handshake, the same for the panel and for a relay: the hub sends `hello` with a nonce, the
 * other side answers `auth` with its own nonce and a proof, the hub answers `ready` with its proof.
 * A proof is an HMAC-SHA256 of both nonces under the pairing token, so the token never crosses the
 * wire and each side checks the other: a program squatting on the port cannot make the panel run
 * anything, and a web page cannot pose as the panel.
 */

export const PROTOCOL_VERSION = 1;
export const DEFAULT_PORT = 18741;
/** Shortest pairing token accepted (the panel makes 64 hex characters). */
export const MIN_TOKEN_LENGTH = 32;

/** WebSocket close codes. */
export const CLOSE = {
  /** The other side's proof was wrong: the tokens differ. */
  auth: 4001,
  /** Another side panel is already connected to this hub. */
  busy: 4002,
  /** Different protocol versions (update the extension or the bridge). */
  version: 4003,
  /** A message that does not belong at this point of the conversation. */
  protocol: 4004,
} as const;

/** Who connects to the hub. */
export type PeerRole = 'panel' | 'relay';

/** A tool as the model sees it: JSON Schema parameters, like the extension's ToolDef. */
export interface WireTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface CallResult {
  text: string;
  /** data: URLs (screenshots, image files). */
  images?: string[];
  error?: boolean;
  /** The user said no to this action in the side panel; nothing was done. */
  declined?: boolean;
}

export type HubMessage =
  | { type: 'hello'; v: number; nonce: string }
  | { type: 'ready'; proof: string }
  /**
   * To the panel: run a tool. `client` names the MCP client that asked (e.g. "claude-code");
   * `session` tells the clients apart (each keeps its own current tab and last snapshot).
   */
  | { type: 'call'; id: string; name: string; args: Record<string, unknown>; client?: string; session?: string }
  | { type: 'cancel'; id: string }
  /**
   * To the panel: the client of this session disconnected (its relay closed); what the panel kept
   * for it can be dropped. The hub's own client ends with the hub, which closes the panel's socket.
   */
  | { type: 'session-end'; session: string }
  /** To a relay: the answer to its call. */
  | ({ type: 'result'; id: string } & CallResult)
  /** To a relay: the panel's tool list changed (null: no panel). */
  | { type: 'tools'; tools: WireTool[] | null };

export type PeerMessage =
  | { type: 'auth'; role: PeerRole; nonce: string; proof: string }
  /** From the panel: the tools it offers now. */
  | { type: 'tools'; tools: WireTool[] }
  /** From the panel: the answer to a call. */
  | ({ type: 'result'; id: string } & CallResult)
  /** From a relay: a call of its client, to pass on to the panel. */
  | { type: 'call'; id: string; name: string; args: Record<string, unknown>; client?: string }
  | { type: 'cancel'; id: string };

const hex = (bytes: ArrayBuffer | Uint8Array) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');

/** A random value in hex: nonces, and the pairing token (32 bytes). */
export function randomHex(bytes = 16): string {
  return hex(crypto.getRandomValues(new Uint8Array(bytes)));
}

/**
 * HMAC-SHA256(token, who, hub nonce, peer nonce). `who` is the side that proves: 'hub', or the
 * connecting side's role, so a proof made for one role is worthless for another.
 */
export async function makeProof(token: string, who: 'hub' | PeerRole, hubNonce: string, peerNonce: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(token), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  // 'browser-pilot' is the extension's earlier name; the label only has to match on both ends.
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(`browser-pilot/${PROTOCOL_VERSION}\n${who}\n${hubNonce}\n${peerNonce}`)));
}

/** Compares two proofs in time that does not depend on where they differ. */
export function sameProof(a: unknown, b: string): boolean {
  if (typeof a !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** A nonce as the other side sent it: hex, of a sane length. */
export function validNonce(n: unknown): n is string {
  return typeof n === 'string' && /^[0-9a-f]{16,128}$/.test(n);
}

/** "Claude Code", "Codex", or the client's own name. */
export function clientLabel(name?: string): string {
  if (!name) return 'MCP';
  if (/claude/i.test(name)) return 'Claude Code';
  if (/codex/i.test(name)) return 'Codex';
  return name;
}
