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

/** The hub signs nothing itself but forwards a lane call's signature (`lproof`) untouched; a hub without this drops it and the panel gives the lane no tab. */
export const CAP_LANE_PROOF = 'lane-proof';
/** The hub steps down when a newer bridge asks (`handover`), and its own client rejoins as a relay of the new hub. */
export const CAP_HANDOVER = 'handover';
/** What this build of the hub offers; sent in `hello`. */
export const HUB_CAPS: readonly string[] = [CAP_LANE_PROOF, CAP_HANDOVER];
/**
 * The bridge's build. Bump it when what a hub forwards or checks changes (a new field it must pass
 * on, a new message it must understand): a newer bridge then takes the hub over from an older one
 * that supports `handover`, and the panel warns when the hub on its port is older than
 * MIN_HUB_BUILD. PROTOCOL_VERSION stays 1 so old peers still connect.
 */
export const BRIDGE_BUILD = 1;
/** The oldest hub build the panel works well with (the one that forwards `lproof`). */
export const MIN_HUB_BUILD = 1;

/** What a hub says about itself in `hello`; every field is missing from a hub older than this change. */
export interface HubInfo {
  readonly caps: readonly string[];
  readonly build?: number;
  readonly pid?: number;
}

/** The hub's self description from a `hello` message, with anything malformed left out. */
export function hubInfoOf(hello: Record<string, unknown>): HubInfo {
  const caps = Array.isArray(hello.caps) ? hello.caps.filter((c): c is string => typeof c === 'string') : [];
  const build = typeof hello.build === 'number' && Number.isFinite(hello.build) ? hello.build : undefined;
  const pid = typeof hello.pid === 'number' && Number.isInteger(hello.pid) && hello.pid > 0 ? hello.pid : undefined;
  return { caps, build, pid };
}

/** A hub that would leave lane calls unproven: it does not forward `lproof`, or it is older than `minBuild`. */
export function hubIsStale(info: HubInfo, minBuild = MIN_HUB_BUILD): boolean {
  return !info.caps.includes(CAP_LANE_PROOF) || (info.build ?? 0) < minBuild;
}

/** A hub that is older than `build` (a hub that does not say its build is older than any). */
export function hubIsOlderThan(info: HubInfo, build: number): boolean {
  return (info.build ?? 0) < build;
}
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
  /** `caps`, `build`, `pid`: what this hub is (see HubInfo); a hub from before they existed sends none. */
  | { type: 'hello'; v: number; nonce: string; caps?: string[]; build?: number; pid?: number }
  /** `session` (to a relay only): the session the hub gives this connection; the relay signs its calls for it (see signCall). */
  | { type: 'ready'; proof: string; session?: string }
  /**
   * To the panel: run a tool. `client` names the MCP client that asked (e.g. "claude-code");
   * `session` tells the clients apart (each keeps its own current tab and last snapshot).
   * A call of a CLI the helper started also carries `session_id` and its call proof (`tcall`,
   * `targs`, `tproof`; see makeCallProof), which no hub can make. A call of a process with a session
   * key carries the same stamp and argument text with `lproof`, its signature (see signCall).
   */
  | { type: 'call'; id: string; name: string; args: Record<string, unknown>; client?: string; session?: string; session_id?: string; tcall?: string; targs?: string; tproof?: string; lproof?: string }
  | { type: 'cancel'; id: string }
  /**
   * To the panel: the client of this session ended (its relay said `bye`, or closed when the panel
   * is an older one); what the panel kept for it can be dropped. A hub that exits cleanly sends it
   * for its own session before it closes the panel's socket.
   */
  | { type: 'session-end'; session: string }
  /** To a relay: the answer to its call. */
  | ({ type: 'result'; id: string } & CallResult)
  /** To a relay: the panel's tool list changed (null: no panel). */
  | { type: 'tools'; tools: WireTool[] | null }
  /**
   * To a panel that announced SESSION_PROOF_CAP: the session's MCP process holds this public key
   * (its own or a relay's `register`). Sent when the panel attaches and when a relay registers.
   */
  | { type: 'register'; session: string; key: string }
  /** To a relay: the panel's challenge for its session, to sign (see signSessionChallenge). */
  | { type: 'challenge'; session: string; nonce: string }
  /**
   * To the panel: the session's signed answer to its challenge. The hub sets `session`.
   */
  | { type: 'answer'; session: string; nonce: string; signature: string }
  /**
   * To a panel that announced SESSION_PROOF_CAP: the relay's connection dropped without `bye`. The
   * client may come back on a new session and prove the same key. Older panels get `session-end`.
   */
  | { type: 'session-drop'; session: string };

export type PeerMessage =
  /** `caps` (panel only, optional): what the panel understands beyond protocol 1, e.g. SESSION_PROOF_CAP. */
  | { type: 'auth'; role: PeerRole; nonce: string; proof: string; caps?: string[] }
  /** From the panel: the tools it offers now. */
  | { type: 'tools'; tools: WireTool[] }
  /** From the panel: the answer to a call. */
  | ({ type: 'result'; id: string } & CallResult)
  /** From a relay: a call of its client, to pass on to the panel. */
  | { type: 'call'; id: string; name: string; args: Record<string, unknown>; client?: string; session_id?: string; tcall?: string; targs?: string; tproof?: string; lproof?: string }
  | { type: 'cancel'; id: string }
  /** From a relay, first after `ready`: its process's public session key. One per connection. */
  | { type: 'register'; key: string }
  /** From a relay: its signature over the hub's `challenge` (the hub adds the session). */
  | { type: 'answer'; nonce: string; signature: string }
  /** From a relay that exits cleanly: end its session at once instead of keeping it for a return. */
  | { type: 'bye' }
  /** From a relay to a hub with CAP_HANDOVER: the relay's `build` is newer; step down so it can become the hub. */
  | { type: 'handover'; build: number }
  /** From the panel: a fresh one-time challenge for a registered session. */
  | { type: 'challenge'; session: string; nonce: string };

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

/**
 * Session proof (workspaces §3.4). Each MCP process makes one ECDSA P-256 key pair when it starts
 * and keeps the private key in memory only (WebCrypto, not extractable). It sends the public key
 * in `register`; the panel answers every registration with a one-time challenge, and the process
 * signs "challenge + session". A process that comes back on a new session after its connection
 * dropped proves the same key and gets its lane back; a new process cannot. The proof never goes
 * into tool arguments, results or logs.
 */
export const SESSION_PROOF_CAP = 'session-proof';

const ECDSA_KEY = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const ECDSA_SIGN = { name: 'ECDSA', hash: 'SHA-256' } as const;

/** The process's signing key: the public half to register, and a signer for challenges. */
export interface SessionKey {
  /** The uncompressed P-256 point, hex (130 characters, starts with 04). */
  readonly publicKey: string;
  /** Signs a challenge for a session: an IEEE P1363 (r || s) signature, hex (128 characters). */
  sign(nonce: string, session: string): Promise<string>;
  /** Signs one call for a session: the stamp, tool name and exact argument text (see laneCallProofData). Same format as `sign`. */
  signCall(session: string, stamp: string, name: string, argsText: string): Promise<string>;
}

/** A public key as `register` carries it. */
export function validSessionKey(k: unknown): k is string {
  return typeof k === 'string' && /^04[0-9a-f]{128}$/.test(k);
}

/** A signature as `answer` carries it. */
export function validSignature(s: unknown): s is string {
  return typeof s === 'string' && /^[0-9a-f]{128}$/.test(s);
}

/** A hub-made session id (12 hex today); the panel and relays accept 8–64 hex characters. */
export function validSessionId(s: unknown): s is string {
  return typeof s === 'string' && /^[0-9a-f]{8,64}$/.test(s);
}

/** What is signed: the label keeps a session proof from meaning anything else. */
export function sessionProofData(nonce: string, session: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`palinurus-session/${PROTOCOL_VERSION}\n${nonce}\n${session}`);
}

function fromHex(h: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/**
 * Lane call proof (workspaces §3.4). The session proof above is per connection; a hub sits between
 * the panel and every process, so it could still push an unsigned call into a proven session's lane.
 * So every call of a process with a session key is signed too: ECDSA over the hub session the call is
 * for, a one-time stamp (see newCallStamp), the tool name and the exact text of the arguments
 * (`targs`). The panel counts a call as its session's lane's only when this verifies under the key
 * that session registered, the stamp is recent and new, and it is checked in order. Anything else is
 * a call of an unproven lane. The signature cannot be moved to another session, tool, arguments or time.
 */
export function laneCallProofData(session: string, stamp: string, name: string, argsText: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`palinurus-lane-call/${PROTOCOL_VERSION}\n${session}\n${stamp}\n${name}\n${argsText}`);
}

/** A call's one-time stamp: Unix milliseconds (13 digits), a dot, 32 random hex characters. */
export function newCallStamp(now: number = Date.now()): string {
  return `${String(now).padStart(13, '0')}.${randomHex(16)}`;
}

/** Whether `signature` is the holder of `key` signing exactly this session, stamp, tool and arguments. False for anything malformed. */
export async function verifyLaneCall(key: unknown, session: unknown, stamp: unknown, name: unknown, argsText: unknown, signature: unknown): Promise<boolean> {
  if (!validSessionKey(key) || !validSessionId(session) || !validCallStamp(stamp) || !validCallName(name)) return false;
  if (typeof argsText !== 'string' || argsText.length > MAX_PROVEN_ARGS || !validSignature(signature)) return false;
  try {
    const pub = await crypto.subtle.importKey('raw', fromHex(key), ECDSA_KEY, false, ['verify']);
    return await crypto.subtle.verify(ECDSA_SIGN, pub, fromHex(signature), laneCallProofData(session, stamp, name, argsText));
  } catch {
    return false;
  }
}

/**
 * The proof fields a process adds to a call it sends for `session`: the stamp, the exact argument
 * text and the signature. None when there is no key, no session, or the call is one a proof cannot
 * cover; the panel then counts the call as unproven.
 */
export async function proveLaneCall(key: SessionKey | null | undefined, session: string | undefined, name: string, args: Record<string, unknown>, now: number = Date.now()): Promise<{ tcall: string; targs: string; lproof: string } | null> {
  if (!key || !validSessionId(session) || !validCallName(name)) return null;
  const text = JSON.stringify(args);
  if (typeof text !== 'string' || text.length > MAX_PROVEN_ARGS) return null;
  const stamp = newCallStamp(now);
  try {
    return { tcall: stamp, targs: text, lproof: await key.signCall(session, stamp, name, text) };
  } catch {
    return null;
  }
}

/** A new key pair for this process. The private key cannot be exported. */
export async function newSessionKey(): Promise<SessionKey> {
  const pair = await crypto.subtle.generateKey(ECDSA_KEY, false, ['sign', 'verify']);
  const publicKey = hex(await crypto.subtle.exportKey('raw', pair.publicKey));
  const privateKey = pair.privateKey;
  return {
    publicKey,
    sign: async (nonce, session) => hex(await crypto.subtle.sign(ECDSA_SIGN, privateKey, sessionProofData(nonce, session))),
    signCall: async (session, stamp, name, argsText) => hex(await crypto.subtle.sign(ECDSA_SIGN, privateKey, laneCallProofData(session, stamp, name, argsText))),
  };
}

/** Whether `signature` is the holder of `key` signing `nonce` for `session`. False for anything malformed. */
export async function verifySessionAnswer(key: unknown, nonce: unknown, session: unknown, signature: unknown): Promise<boolean> {
  if (!validSessionKey(key) || !validNonce(nonce) || !validSessionId(session) || !validSignature(signature)) return false;
  try {
    const pub = await crypto.subtle.importKey('raw', fromHex(key), ECDSA_KEY, false, ['verify']);
    return await crypto.subtle.verify(ECDSA_SIGN, pub, fromHex(signature), sessionProofData(nonce, session));
  } catch {
    return false;
  }
}

/**
 * Terminal call proof. A CLI the panel started through the helper has a secret that only the
 * helper, the panel (from `started`) and that CLI's MCP server (from the session's private folder)
 * know. Every call the server makes for that terminal session carries an HMAC-SHA256 under the
 * secret over the terminal session id, a one-time stamp (millisecond time and random hex), the
 * tool name and the exact text of the arguments (`targs`). The panel runs a call as that terminal
 * session (personal access, relaxed confirmation, folder rights) only when the proof checks, uses
 * the arguments from `targs`, and refuses a stamp it has seen or that is not recent.
 *
 * The proof is on the call, not on the connection: the hub sits between the panel and every
 * process and picks the session ids, so a proof tied to a hub-named session could be had by a
 * hostile hub from any sibling and spent on a session it controls. A call proof cannot be moved
 * to other arguments, another tool or a later time, and only the holder of the secret can make one.
 * Nothing here reaches tool arguments, results or logs.
 */

/** A helper session id as the panel sees it (the helper makes 26 base32 characters). */
export function validTerminalId(s: unknown): s is string {
  return typeof s === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(s);
}

/** The helper's secret for one session: 32 random bytes, hex. */
export function validTerminalSecret(s: unknown): s is string {
  return typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
}

/** A call proof as `tproof` carries it (HMAC-SHA256, hex). */
export function validCallProof(s: unknown): s is string {
  return typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
}

/** A call's one-time stamp: Unix milliseconds (13 digits), a dot, 32 random hex characters. */
export function validCallStamp(s: unknown): s is string {
  return typeof s === 'string' && /^\d{13}\.[0-9a-f]{32}$/.test(s);
}

/** The time a stamp was made. */
export function callStampTime(stamp: string): number {
  return Number(stamp.slice(0, 13));
}

/** A tool name as a proof allows it: no newline, so the fields of the MACed text cannot shift. */
export function validCallName(s: unknown): s is string {
  return typeof s === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(s);
}

/** Longest `targs` a proof covers. */
export const MAX_PROVEN_ARGS = 16 << 20;

/**
 * What is MACed: the label keeps a call proof from meaning anything else. `session` is the hub session the
 * call is sent for (what the lane proof signs), so a hub cannot replay an intercepted proof from a session of its own.
 * The label has its own version (/2: with the session); the Go helper writes the same bytes.
 */
export function callProofData(session: string, terminalId: string, stamp: string, name: string, argsText: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`palinurus-call/2\n${session}\n${terminalId}\n${stamp}\n${name}\n${argsText}`);
}

/** HMAC-SHA256 keyed by the secret's hex text. */
export async function makeCallProof(secret: string, session: string, terminalId: string, stamp: string, name: string, argsText: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, callProofData(session, terminalId, stamp, name, argsText)));
}

/** Whether `proof` is the MAC of exactly this hub session, terminal session, stamp, tool and arguments under `secret`. False for anything malformed. */
export async function verifyCallProof(secret: unknown, session: unknown, terminalId: unknown, stamp: unknown, name: unknown, argsText: unknown, proof: unknown): Promise<boolean> {
  if (!validTerminalSecret(secret) || !validSessionId(session) || !validTerminalId(terminalId) || !validCallStamp(stamp) || !validCallName(name)) return false;
  if (typeof argsText !== 'string' || argsText.length > MAX_PROVEN_ARGS || !validCallProof(proof)) return false;
  try {
    return sameProof(proof, await makeCallProof(secret, session, terminalId, stamp, name, argsText));
  } catch {
    return false;
  }
}
