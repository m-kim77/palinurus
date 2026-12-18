/**
 * The output each CLI session has produced, kept per session so one xterm can show any of them:
 * switching sessions clears the xterm and writes the selected session's buffer again.
 */

/** The most output kept for one session (bytes). The helper keeps a replay buffer of its own; this one bounds the panel. */
export const MAX_SESSION_BUFFER_BYTES = 1024 * 1024;

export class SessionBuffers {
  private readonly buffers = new Map<string, { chunks: Uint8Array[]; bytes: number }>();

  constructor(private readonly maxBytes = MAX_SESSION_BUFFER_BYTES) {}

  has(id: string): boolean {
    return this.buffers.has(id);
  }

  size(id: string): number {
    return this.buffers.get(id)?.bytes ?? 0;
  }

  /** Adds output at the end and drops the oldest output beyond the limit. */
  append(id: string, bytes: Uint8Array): void {
    if (bytes.length === 0 && this.buffers.has(id)) return;
    const prev = this.buffers.get(id) ?? { chunks: [], bytes: 0 };
    const added = bytes.length > this.maxBytes ? bytes.slice(bytes.length - this.maxBytes) : bytes;
    const chunks = [...prev.chunks, added];
    let total = prev.bytes + added.length;
    // Whole chunks go first; the newest chunk always stays.
    while (total > this.maxBytes && chunks.length > 1) total -= chunks.shift()!.length;
    this.buffers.set(id, { chunks, bytes: total });
  }

  /** Starts the session's buffer over with `bytes`. */
  replace(id: string, bytes: Uint8Array): void {
    this.buffers.delete(id);
    this.append(id, bytes);
    if (!this.buffers.has(id)) this.buffers.set(id, { chunks: [], bytes: 0 });
  }

  /** All the kept output of one session as one array; empty for an unknown session. */
  read(id: string): Uint8Array {
    const entry = this.buffers.get(id);
    if (!entry || entry.chunks.length === 0) return new Uint8Array(0);
    if (entry.chunks.length === 1) return entry.chunks[0]!;
    const out = new Uint8Array(entry.bytes);
    let at = 0;
    for (const chunk of entry.chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }
    return out;
  }

  drop(id: string): void {
    this.buffers.delete(id);
  }

  clear(): void {
    this.buffers.clear();
  }
}
