/**
 * Audit events from the extension wait in chrome.storage.local until the
 * helper (the only writer of audit.jsonl, design 3.1) is connected.
 * Events carry no values; the helper also filters them again.
 */
import type { ExtToHelperMessage } from './protocol';

export type AuditEvent = Extract<ExtToHelperMessage, { type: 'audit' }>;

export const AUDIT_QUEUE_KEY = 'nativeAuditQueue';
/** Oldest events are dropped beyond this many, so storage cannot grow without bound. */
export const MAX_QUEUED_AUDIT = 500;

let chain: Promise<unknown> = Promise.resolve();

/** Serializes read-modify-write cycles so concurrent calls cannot lose events. */
function exclusive<T>(task: () => Promise<T>): Promise<T> {
  const run = chain.then(task, task);
  chain = run.catch(() => {});
  return run;
}

async function load(): Promise<AuditEvent[]> {
  const stored = (await chrome.storage.local.get(AUDIT_QUEUE_KEY))[AUDIT_QUEUE_KEY];
  return Array.isArray(stored) ? (stored as AuditEvent[]) : [];
}

async function save(queue: readonly AuditEvent[]): Promise<void> {
  if (queue.length === 0) await chrome.storage.local.remove(AUDIT_QUEUE_KEY);
  else await chrome.storage.local.set({ [AUDIT_QUEUE_KEY]: queue });
}

export function enqueueAudit(event: AuditEvent): Promise<void> {
  const stamped: AuditEvent = { ...event, at: event.at ?? new Date().toISOString() };
  return exclusive(async () => {
    const queue = [...(await load()), stamped];
    await save(queue.slice(-MAX_QUEUED_AUDIT));
  });
}

export function queuedAuditCount(): Promise<number> {
  return exclusive(async () => (await load()).length);
}

/** Sends events oldest first; stops at the first one `send` refuses. Returns how many were sent. */
export function flushAuditQueue(send: (event: AuditEvent) => boolean): Promise<number> {
  return exclusive(async () => {
    const queue = await load();
    let sent = 0;
    while (sent < queue.length && send(queue[sent])) sent++;
    if (sent > 0) await save(queue.slice(sent));
    return sent;
  });
}
