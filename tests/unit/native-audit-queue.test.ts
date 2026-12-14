import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUDIT_QUEUE_KEY,
  MAX_QUEUED_AUDIT,
  enqueueAudit,
  flushAuditQueue,
  queuedAuditCount,
} from '../../src/lib/native/audit-queue';

const mem = new Map<string, unknown>();

beforeEach(() => {
  mem.clear();
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: vi.fn(async (key: string) => (mem.has(key) ? { [key]: structuredClone(mem.get(key)) } : {})),
        set: vi.fn(async (obj: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(obj)) mem.set(k, structuredClone(v));
        }),
        remove: vi.fn(async (key: string) => {
          mem.delete(key);
        }),
      },
    },
  });
});

describe('native audit queue', () => {
  it('queues events while the helper is not connected and keeps their time', async () => {
    await enqueueAudit({ type: 'audit', action: 'click_approved', details: { site: 'a.com' } });
    expect(await queuedAuditCount()).toBe(1);
    const stored = mem.get(AUDIT_QUEUE_KEY) as Array<{ at?: string }>;
    expect(typeof stored[0].at).toBe('string');
  });

  it('sends queued events in order after connecting and empties the queue', async () => {
    await enqueueAudit({ type: 'audit', action: 'a' });
    await enqueueAudit({ type: 'audit', action: 'b' });
    const sent: string[] = [];
    const n = await flushAuditQueue((m) => (sent.push(m.action), true));
    expect(n).toBe(2);
    expect(sent).toEqual(['a', 'b']);
    expect(await queuedAuditCount()).toBe(0);
  });

  it('keeps events that could not be sent', async () => {
    await enqueueAudit({ type: 'audit', action: 'a' });
    await enqueueAudit({ type: 'audit', action: 'b' });
    let calls = 0;
    const n = await flushAuditQueue(() => ++calls === 1);
    expect(n).toBe(1);
    expect(await queuedAuditCount()).toBe(1);
  });

  it('drops the oldest events beyond the cap', async () => {
    for (let i = 0; i < MAX_QUEUED_AUDIT + 5; i++) {
      await enqueueAudit({ type: 'audit', action: `e${i}` });
    }
    expect(await queuedAuditCount()).toBe(MAX_QUEUED_AUDIT);
    const sent: string[] = [];
    await flushAuditQueue((m) => (sent.push(m.action), true));
    expect(sent[0]).toBe('e5');
  });

  it('does not lose events enqueued concurrently', async () => {
    await Promise.all([1, 2, 3, 4].map((i) => enqueueAudit({ type: 'audit', action: `c${i}` })));
    expect(await queuedAuditCount()).toBe(4);
  });
});
