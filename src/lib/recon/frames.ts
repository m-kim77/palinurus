/**
 * WebSocket and server-sent event frames, recorded per connection with fixed limits, and the text
 * list_sockets and get_frames give the model. Free of browser APIs: the network recorder feeds it.
 */
import { USER_UNMASKED, cut, find, joinMasked, maskedPolicy, plain, policyFor, shown, type MaskContext, type Masked, type MaskPolicy } from '../mask';
import { heldSecrets } from '../mask/body';

export const FRAME_LIMITS = {
  /** Text frames up to this many characters are kept whole. */
  textKeep: 4_096,
  /** Characters (text) or bytes (binary, as hex) kept of a frame that is not kept whole. */
  textPrefix: 120,
  binaryPrefixBytes: 32,
  perConnection: 2_000,
  connectionsPerTab: 20,
  /** Held credential values kept per connection, so an echo after its frame was dropped is still hidden. */
  secretsPerConnection: 500,
  limitDefault: 50,
  limitMax: 200,
  charsDefault: 500,
  charsMin: 50,
  charsMax: 4_000,
} as const;

export type FrameDirection = 'sent' | 'received';
export type SocketKind = 'websocket' | 'sse';

export interface Frame {
  /** 1-based number of the frame in its connection, counting dropped ones. */
  seq: number;
  direction: FrameDirection;
  at: number;
  opcode: number;
  /** Characters of a text frame, bytes of a binary one. */
  length: number;
  binary: boolean;
  /** The whole text, when it is at most textKeep long. */
  text?: string;
  /** The start of a frame that is not kept whole: text, or hex for binary. */
  prefix?: string;
  /**
   * A text frame not kept whole: its start as the model may see it, masked from the whole payload
   * (a start cut inside a JSON value no longer parses), and the credential values that payload held.
   */
  maskedPrefix?: string;
  secrets?: string[];
  /** A server-sent event's name. */
  event?: string;
}

export interface SocketConn {
  id: string;
  tabId: number;
  requestId: string;
  kind: SocketKind;
  url: string;
  openedAt: number;
  closedAt?: number;
  status?: number;
  error?: string;
  frames: Frame[];
  /** Frames dropped because the connection kept more than perConnection. */
  dropped: number;
  /** Credential values any text frame of this connection held, dropped frames included. */
  secrets: string[];
  sent: number;
  received: number;
  lastAt: number;
}

const OPCODE_NAMES: Record<number, string> = { 0: 'continuation', 1: 'text', 2: 'binary', 8: 'close', 9: 'ping', 10: 'pong' };

function base64Bytes(b64: string): Uint8Array {
  try {
    return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  } catch {
    return new Uint8Array();
  }
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

function makeFrame(seq: number, direction: FrameDirection, opcode: number, payload: string, at: number, event?: string): Frame {
  const base = { seq, direction, at, opcode, ...(event ? { event } : {}) };
  if (opcode === 2) {
    const bytes = base64Bytes(payload);
    return { ...base, binary: true, length: bytes.length, prefix: hex(bytes.subarray(0, FRAME_LIMITS.binaryPrefixBytes)) };
  }
  if (payload.length <= FRAME_LIMITS.textKeep) return { ...base, binary: false, length: payload.length, text: payload };
  return {
    ...base,
    binary: false,
    length: payload.length,
    prefix: payload.slice(0, FRAME_LIMITS.textPrefix),
    maskedPrefix: shown('body', payload, maskedPolicy({})).slice(0, FRAME_LIMITS.textPrefix),
  };
}

const copy = (c: SocketConn): SocketConn => ({ ...c, frames: [...c.frames], secrets: [...c.secrets] });

/** The connection's held values with those of a new text payload, newest kept within the limit. */
function withSecrets(known: readonly string[], opcode: number, payload: string): string[] {
  if (opcode === 2) return [...known];
  const added = heldSecrets(payload).filter((v) => !known.includes(v));
  return [...known, ...added].slice(-FRAME_LIMITS.secretsPerConnection);
}

/** The frames of every connection, per tab, within FRAME_LIMITS. */
export class FrameStore {
  private conns = new Map<string, SocketConn>();
  private droppedPerTab = new Map<number, number>();
  private seq = 0;

  constructor(private now: () => number = Date.now) {}

  open(tabId: number, requestId: string, url: string, kind: SocketKind): void {
    const at = this.now();
    this.conns.set(requestId, { id: `ws${++this.seq}`, tabId, requestId, kind, url, openedAt: at, frames: [], dropped: 0, secrets: [], sent: 0, received: 0, lastAt: at });
    const ofTab = [...this.conns.values()].filter((c) => c.tabId === tabId);
    const excess = ofTab.length - FRAME_LIMITS.connectionsPerTab;
    for (const old of ofTab.slice(0, Math.max(0, excess))) this.conns.delete(old.requestId);
    if (excess > 0) this.droppedPerTab.set(tabId, (this.droppedPerTab.get(tabId) ?? 0) + excess);
  }

  has(requestId: string): boolean {
    return this.conns.has(requestId);
  }

  handshake(requestId: string, status: number): void {
    const c = this.conns.get(requestId);
    if (c) this.conns.set(requestId, { ...c, status, lastAt: this.now() });
  }

  frame(requestId: string, direction: FrameDirection, opcode: number, payload: string, event?: string): void {
    const c = this.conns.get(requestId);
    if (!c) return;
    const at = this.now();
    const seq = c.sent + c.received + 1;
    // The array is this store's own, never handed out (list and get return copies): pushing keeps a busy socket cheap.
    c.frames.push(makeFrame(seq, direction, opcode, payload, at, event));
    const over = c.frames.length - FRAME_LIMITS.perConnection;
    if (over > 0) c.frames.splice(0, over);
    this.conns.set(requestId, {
      ...c,
      dropped: c.dropped + Math.max(0, over),
      secrets: withSecrets(c.secrets, opcode, payload),
      sent: c.sent + (direction === 'sent' ? 1 : 0),
      received: c.received + (direction === 'received' ? 1 : 0),
      lastAt: at,
    });
  }

  close(requestId: string): void {
    const c = this.conns.get(requestId);
    if (c && c.closedAt == null) this.conns.set(requestId, { ...c, closedAt: this.now(), lastAt: this.now() });
  }

  error(requestId: string, message: string): void {
    const c = this.conns.get(requestId);
    if (c) this.conns.set(requestId, { ...c, error: message, lastAt: this.now() });
  }

  list(tabId: number): SocketConn[] {
    return [...this.conns.values()].filter((c) => c.tabId === tabId).map(copy);
  }

  byRequest(requestId: string): SocketConn | undefined {
    const c = this.conns.get(requestId);
    return c ? copy(c) : undefined;
  }

  droppedConnections(tabId: number): number {
    return this.droppedPerTab.get(tabId) ?? 0;
  }

  clear(): void {
    this.conns.clear();
    this.droppedPerTab.clear();
  }
}

export interface FrameArgs {
  id: string;
  direction: FrameDirection | 'all';
  filter: string;
  offset: number;
  limit: number;
  maxChars: number;
}

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

export function readFrameArgs(args: Record<string, unknown>): FrameArgs {
  const direction = String(args.direction ?? 'all').trim().toLowerCase();
  return {
    id: String(args.id ?? '').trim().replace(/^\[|\]$/g, ''),
    direction: direction === 'sent' || direction === 'received' ? direction : 'all',
    filter: typeof args.filter === 'string' ? args.filter.trim().toLowerCase() : '',
    offset: Math.max(0, Math.floor(Number(args.offset) || 0)),
    limit: clamp(Math.floor(Number(args.limit) || FRAME_LIMITS.limitDefault), 1, FRAME_LIMITS.limitMax),
    maxChars: clamp(Math.floor(Number(args.max_chars) || FRAME_LIMITS.charsDefault), FRAME_LIMITS.charsMin, FRAME_LIMITS.charsMax),
  };
}

/** Raw-ness is decided per connection from its own address. */
export interface FrameTextOptions extends MaskContext {
  /** Only the user's own Developer tools view with "Hide secrets" off sets this. */
  readonly userUnmasked?: boolean;
}

const policyOf = (url: string, opts: FrameTextOptions): MaskPolicy => (opts.userUnmasked ? USER_UNMASKED : policyFor(url, opts));

const time = (at: number) => new Date(at).toISOString().slice(11, 23);
const kindName = (k: SocketKind) => (k === 'sse' ? 'Server-sent events' : 'WebSocket');

export function socketsText(conns: readonly SocketConn[], droppedConnections: number, opts: FrameTextOptions): string {
  const note = 'Read only: nothing was sent. Sending frames is not possible with these tools.';
  if (!conns.length) return `No WebSocket or server-sent event connections were recorded in this tab. They are recorded while the Palinurus panel is open; reload the page to record them from the start. ${note}`;
  const lines = conns.map((c) => {
    const policy = policyOf(c.url, opts);
    const url = shown('url', c.url, policy);
    const state = c.error ? `error: ${shown('text', c.error, policy)}` : c.closedAt != null ? `closed ${time(c.closedAt)}` : 'open';
    const dropped = c.dropped ? ` (${c.dropped} oldest dropped)` : '';
    return `[${c.id}] ${kindName(c.kind)} ${url} · ${c.status ?? '—'} · ${state} · opened ${time(c.openedAt)} · ${c.sent} sent, ${c.received} received${dropped} · last activity ${time(c.lastAt)}`;
  });
  const more = droppedConnections ? [`${droppedConnections} older connections of this tab were dropped (at most ${FRAME_LIMITS.connectionsPerTab} are kept).`] : [];
  return [`${conns.length} connection${conns.length === 1 ? '' : 's'} (times in UTC). Use get_frames with an id.`, ...lines, ...more, note].join('\n');
}

/** A frame's payload as the model may see it, masked whole before anything is searched or cut. */
function payloadOf(f: Frame, conn: SocketConn, policy: MaskPolicy): Masked {
  if (f.binary) return plain(`binary, ${f.length} bytes${policy.raw ? `: ${f.prefix ?? ''}${f.length > FRAME_LIMITS.binaryPrefixBytes ? '…' : ''}` : ''}`);
  const extra = { secrets: conn.secrets };
  if (f.text != null) return shown('body', f.text, policy, extra);
  const start = policy.raw ? shown('body', f.prefix ?? '', policy) : shown('body', f.maskedPrefix ?? '', policy, { ...extra, truncated: true });
  return joinMasked([start, plain(`… (${f.length} chars; only the start was kept)`)]);
}

export function framesText(conn: SocketConn, args: FrameArgs, opts: FrameTextOptions): string {
  const policy = policyOf(conn.url, opts);
  const shownFrames = conn.frames
    .filter((f) => args.direction === 'all' || f.direction === args.direction)
    .map((f) => ({ f, payload: payloadOf(f, conn, policy) }))
    // Searched after masking: a filter must not tell whether a hidden value is there.
    .filter(({ payload }) => find(payload, args.filter));
  const head = `[${conn.id}] ${kindName(conn.kind)} ${shown('url', conn.url, policy)}${conn.dropped ? ` · ${conn.dropped} oldest frames dropped` : ''}`;
  // The filter is not echoed: a part of a hidden value typed as a filter would come back verbatim.
  if (!shownFrames.length) return `${head}\nNo frames match${args.filter ? ' the filter' : ''}${args.direction !== 'all' ? ` (${args.direction})` : ''}.`;
  if (args.offset >= shownFrames.length) return `${head}\nThere are only ${shownFrames.length} matching frames; offset ${args.offset} is past the end.`;
  const page = shownFrames.slice(args.offset, args.offset + args.limit);
  const end = args.offset + page.length;
  const lines = page.map(({ f, payload }) => {
    const arrow = f.direction === 'sent' ? '→ sent' : '← received';
    const kind = f.event ? `event ${shown('text', f.event, policy)}` : OPCODE_NAMES[f.opcode] ?? `opcode ${f.opcode}`;
    return `#${f.seq} ${arrow} ${time(f.at)} ${kind}: ${cut(payload, args.maxChars)}`;
  });
  return [
    head,
    `Frames ${args.offset + 1}-${end}, ${page.length} of ${shownFrames.length} matching.${end < shownFrames.length ? ` Next page: offset=${end}.` : ''}${policy.raw ? '' : ' Credential fields of JSON payloads, and their values wherever they appear again, are hidden.'}`,
    ...lines,
  ].join('\n');
}
