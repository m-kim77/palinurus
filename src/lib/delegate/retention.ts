/**
 * Which finished records stay (§4.6): per session, the latest read ones up to a count and a byte
 * limit, oldest read first out; records not read yet are kept apart and never pushed out by them.
 */
import { MAX_UNVIEWED_PER_SESSION, MAX_VIEWED_BYTES_PER_SESSION, MAX_VIEWED_PER_SESSION } from './limits';
import type { DelegateRecord } from './types';

/** What retention needs to know of a kept run. */
export interface KeptRun {
  run: string;
  session: string;
  done: boolean;
  /** When its finished record was first read; unset: not read yet. */
  viewedAt?: number;
  bytes: number;
}

export interface RetentionLimits {
  viewed: number;
  viewedBytes: number;
  unviewed: number;
}

export const RETENTION: RetentionLimits = { viewed: MAX_VIEWED_PER_SESSION, viewedBytes: MAX_VIEWED_BYTES_PER_SESSION, unviewed: MAX_UNVIEWED_PER_SESSION };

/** A record's size as kept: its JSON in UTF-8. */
export function recordBytes(r: DelegateRecord): number {
  return new TextEncoder().encode(JSON.stringify(r)).length;
}

/** The read records of a session to drop, oldest read first, until both limits hold. The latest read one always stays. */
export function toEvict(runs: readonly KeptRun[], session: string, limits: RetentionLimits = RETENTION): string[] {
  const viewed = runs.filter((r) => r.session === session && r.done && r.viewedAt != null).sort((a, b) => (a.viewedAt ?? 0) - (b.viewedAt ?? 0));
  let bytes = viewed.reduce((n, r) => n + r.bytes, 0);
  const out: string[] = [];
  for (let i = 0; i < viewed.length - 1 && (viewed.length - out.length > limits.viewed || bytes > limits.viewedBytes); i++) {
    out.push(viewed[i].run);
    bytes -= viewed[i].bytes;
  }
  return out;
}

/** The session has as many finished, unread records as it may keep: new delegations wait until some are read. */
export function unviewedFull(runs: readonly KeptRun[], session: string, limits: RetentionLimits = RETENTION): boolean {
  return runs.filter((r) => r.session === session && r.done && r.viewedAt == null).length >= limits.unviewed;
}
