import { beforeEach, describe, expect, it, vi } from 'vitest';
import { aggregateUsage } from '../../src/lib/usage/aggregate';
import { loadUsageRecords, rateUsageRecord, sanitizeRecord, upsertUsageRecord, USAGE_STORAGE_KEY, type RunRecord } from '../../src/lib/usage/store';
import { recordDelegateUsage, usageIdOf, usageRecordOf } from '../../src/lib/delegate/usage';
import { diagnosis, record } from './delegate-panel-fixtures';

const base = (o: Partial<RunRecord> = {}): RunRecord => ({
  id: crypto.randomUUID(), at: 1_700_000_000_000, source: 'chat', providerKind: 'ollama', model: 'qwen3:8b', thinking: 'on',
  llmCalls: 2, toolCalls: 3, promptTokens: 100, outputTokens: 40, totalMs: 1000, reason: 'answer', ...o,
});

let mem: Record<string, unknown>;
beforeEach(() => {
  mem = {};
  vi.stubGlobal('chrome', { storage: { local: { get: async (k: string) => ({ [k]: mem[k] }), set: async (o: Record<string, unknown>) => Object.assign(mem, o), remove: async (k: string) => { delete mem[k]; } } } });
});

describe('delegate source in the usage store', () => {
  it('accepts the delegate source and the needs-user and timeout reasons', () => {
    expect(sanitizeRecord(base({ source: 'delegate', reason: 'needs-user' }))?.source).toBe('delegate');
    expect(sanitizeRecord(base({ source: 'delegate', reason: 'timeout' }))?.reason).toBe('timeout');
    expect(sanitizeRecord(base({ source: 'bogus' as never }))).toBeNull();
  });

  it('reads records stored before the change unchanged', async () => {
    const old = [base({ id: 'a' }), base({ id: 'b', source: 'automation', passed: true }), base({ id: 'c', reason: 'reader' })];
    mem[USAGE_STORAGE_KEY] = old;
    expect(await loadUsageRecords()).toEqual(old);
  });

  it('keeps chat totals apart from delegate totals and counts delegate in the whole', () => {
    const s = aggregateUsage([base(), base({ source: 'delegate', promptTokens: 500, outputTokens: 50, id: 'd1' }), base({ source: 'automation', id: 'a1' })]);
    expect(s.totalRuns).toBe(3);
    expect(s.bySource.delegate).toEqual({ runs: 1, promptTokens: 500, outputTokens: 50 });
    expect(s.bySource.chat).toEqual({ runs: 1, promptTokens: 100, outputTokens: 40 });
    expect(s.totalPromptTokens).toBe(700);
    expect(s.rows[0].chatRuns + s.rows[0].autoRuns + s.rows[0].delegateRuns).toBe(3);
    expect(s.rows[0].delegateRuns).toBe(1);
    const only = aggregateUsage([base(), base({ source: 'delegate', id: 'd2' })], { source: 'delegate' });
    expect(only.totalRuns).toBe(1);
    expect(only.bySource.chat.runs).toBe(0);
  });

  it('does not let delegate runs touch the success rate, and leaves needs-user out of the completion rate', () => {
    const s = aggregateUsage([
      base({ source: 'delegate', id: 'd1', reason: 'answer' }),
      base({ source: 'delegate', id: 'd2', reason: 'needs-user' }),
      base({ source: 'delegate', id: 'd3', reason: 'timeout' }),
      base({ source: 'delegate', id: 'd4', reason: 'error' }),
    ]);
    expect(s.overallSuccessRate).toBeNull();
    expect(s.overallCompletionRate).toBe(33); // 1 of 3 (needs-user left out)
  });

  it('leaves timeouts of a wait for a person out of the completion rate, and counts an execution timeout', () => {
    const wait = (id: string, scope?: 'approval' | 'user' | 'execution') => base({ source: 'delegate', id, reason: 'timeout', ...(scope === 'approval' || scope === 'user' ? { waitTimeout: true } : {}) });
    expect(aggregateUsage([base({ source: 'delegate', id: 'ok' }), wait('a', 'approval'), wait('u', 'user')]).overallCompletionRate).toBe(100);
    expect(aggregateUsage([base({ source: 'delegate', id: 'ok' }), wait('e', 'execution')]).overallCompletionRate).toBe(50);
    expect(usageRecordOf(record({ state: 'done', reason: 'timeout', timeoutScope: 'user' })).waitTimeout).toBe(true);
    expect(usageRecordOf(record({ state: 'done', reason: 'timeout', timeoutScope: 'execution' })).waitTimeout).toBeUndefined();
  });

  it('rewrites a run as one record and keeps a rating given meanwhile', async () => {
    await upsertUsageRecord(base({ id: 'x', rating: 'up', llmCalls: 1 }));
    await upsertUsageRecord(base({ id: 'x', llmCalls: 4 }));
    await upsertUsageRecord(base({ id: 'y' }));
    const all = await loadUsageRecords();
    expect(all).toHaveLength(2);
    expect(all.find((r) => r.id === 'x')).toMatchObject({ llmCalls: 4, rating: 'up' });
  });
});

describe('recording a delegated run', () => {
  it('maps the record to counts, the model and no text', () => {
    const r = record({ state: 'done', reason: 'answer', task: 'secret task', answer: 'secret answer', usage: { modelCalls: 3, modelMs: 2000, toolMs: 100, promptTokens: 900, outputTokens: 100 }, endedAt: 1_700_000_005_000 });
    const u = usageRecordOf(r);
    expect(u).toMatchObject({ source: 'delegate', providerKind: 'openai', model: 'gemma-3-27b', llmCalls: 3, toolCalls: 2, promptTokens: 900, outputTokens: 100, reason: 'answer', totalMs: 5000, tokPerSec: 50 });
    expect(u.id).toBe(usageIdOf(r));
    expect(u.final).toBe(true);
    expect(JSON.stringify(u)).not.toMatch(/secret|1234|Codex/);
  });

  it('writes an unfinished run as aborted and the end replaces it', async () => {
    const running = record({ state: 'running' });
    await recordDelegateUsage(running);
    expect((await loadUsageRecords())[0].reason).toBe('aborted');
    await recordDelegateUsage({ ...running, state: 'done', reason: 'timeout', endedAt: running.startedAt + 10 });
    const all = await loadUsageRecords();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ reason: 'timeout', source: 'delegate' });
  });

  it('records an unknown provider kind as other, not as openai', () => {
    const r = record();
    expect(usageRecordOf({ ...r, model: { ...r.model, kind: 'weird' } }).providerKind).toBe('other');
    expect(usageRecordOf(r).providerKind).toBe('openai');
  });

  it('keeps two runs with the same run id (a panel reopened) as two records, and the second never inherits a rating', async () => {
    const first = record({ run: 'd1', state: 'done', reason: 'answer', endedAt: 1_700_000_002_000 });
    await recordDelegateUsage(first);
    await rateUsageRecord(usageIdOf(first), 'up');
    const second = record({ run: 'd1', startedAt: 1_800_000_000_000, updatedAt: 1_800_000_000_000, usage: { ...first.usage, promptTokens: 7 } });
    await recordDelegateUsage(second);
    const all = await loadUsageRecords();
    expect(all).toHaveLength(2);
    expect(usageIdOf(first)).not.toBe(usageIdOf(second));
    expect(all.find((x) => x.id === usageIdOf(second))).toMatchObject({ promptTokens: 7, reason: 'aborted' });
    expect(all.find((x) => x.id === usageIdOf(second))?.rating).toBeUndefined();
    expect(all.find((x) => x.id === usageIdOf(first))?.rating).toBe('up');
    expect(usageIdOf(first).length).toBeLessThanOrEqual(64);
  });

  it('gives different ids to the same run id of different sessions', () => {
    const a = record();
    expect(usageIdOf(a)).not.toBe(usageIdOf({ ...a, requester: { ...a.requester, session: 's2' } }));
  });

  it('never lets a stale write revert a final record or lower the counts', async () => {
    const final = record({ state: 'done', reason: 'answer', endedAt: 1_700_000_005_000, usage: { modelCalls: 5, modelMs: 1000, toolMs: 0, promptTokens: 900, outputTokens: 100 } });
    await recordDelegateUsage(final);
    await recordDelegateUsage({ ...record({ state: 'running', run: final.run }), usage: { ...final.usage, modelCalls: 2, promptTokens: 300 } });
    const [stored] = await loadUsageRecords();
    expect(stored).toMatchObject({ reason: 'answer', final: true, llmCalls: 5, promptTokens: 900, totalMs: 5000 });
    // a later, final write with more is taken
    await recordDelegateUsage({ ...final, usage: { ...final.usage, modelCalls: 6 } });
    expect((await loadUsageRecords())[0].llmCalls).toBe(6);
  });

  it('adds the diagnosis question to the run usage', () => {
    const r = record({ state: 'done', reason: 'max-steps', endedAt: 1_700_000_005_000, usage: { modelCalls: 3, modelMs: 2000, toolMs: 0, promptTokens: 900, outputTokens: 100 } });
    const u = usageRecordOf(r, diagnosis());
    expect(u).toMatchObject({ llmCalls: 4, promptTokens: 901, outputTokens: 101, totalMs: 5001 });
    expect(usageRecordOf(r).llmCalls).toBe(3);
  });
});
