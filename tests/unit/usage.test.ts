import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { aggregateUsage, usageToCsv } from '../../src/lib/usage/aggregate';
import {
  appendUsageRecord,
  clearUsageRecords,
  loadUsageRecords,
  MAX_USAGE_RECORDS,
  rateUsageRecord,
  sanitizeRecord,
  USAGE_STORAGE_KEY,
  type RunRecord,
} from '../../src/lib/usage/store';

function makeRecord(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: crypto.randomUUID(),
    at: 1_700_000_000_000,
    source: 'chat',
    providerKind: 'ollama',
    model: 'qwen3:8b',
    thinking: 'on',
    llmCalls: 2,
    toolCalls: 3,
    promptTokens: 1200,
    outputTokens: 300,
    totalMs: 4000,
    ttftMs: 450,
    tokPerSec: 32.5,
    reason: 'answer',
    ...overrides,
  };
}

describe('usage store (ring buffer, PII stripping, ratings)', () => {
  let mem: Record<string, unknown> = {};

  beforeEach(() => {
    mem = {};
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: async (k: string) => ({ [k]: mem[k] }),
          set: async (obj: Record<string, unknown>) => Object.assign(mem, obj),
          remove: async (k: string) => {
            delete mem[k];
          },
        },
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('strips any extraneous PII fields (url, prompt, content) when sanitizing', () => {
    const dirty = {
      ...makeRecord({ id: 'r1' }),
      url: 'https://secret.corp/payroll',
      prompt: 'my password is xyz',
      content: 'private page text',
      apiKey: 'sk-123',
    };
    const clean = sanitizeRecord(dirty)!;
    expect(clean.id).toBe('r1');
    expect((clean as any).url).toBeUndefined();
    expect((clean as any).prompt).toBeUndefined();
    expect((clean as any).content).toBeUndefined();
    expect((clean as any).apiKey).toBeUndefined();
    expect(Object.keys(clean).every((k) => !['url', 'prompt', 'content', 'apiKey'].includes(k))).toBe(true);
  });

  it('enforces a 2,000-record ring buffer keeping the newest entries', async () => {
    const seed: RunRecord[] = [];
    for (let i = 0; i < MAX_USAGE_RECORDS; i++) {
      seed.push(makeRecord({ id: `old-${i}`, at: 1000 + i }));
    }
    mem[USAGE_STORAGE_KEY] = seed;

    await appendUsageRecord(makeRecord({ id: 'newest-1', at: 999999 }));
    const loaded = await loadUsageRecords();
    expect(loaded).toHaveLength(MAX_USAGE_RECORDS);
    expect(loaded[0].id).toBe('old-1');
    expect(loaded.at(-1)?.id).toBe('newest-1');
  });

  it('updates and clears thumbs ratings, preserves xhigh/max/default thinking, and serializes concurrent writes', async () => {
    await Promise.all([
      appendUsageRecord(makeRecord({ id: 'c1', thinking: 'xhigh' })),
      appendUsageRecord(makeRecord({ id: 'c2', thinking: 'max' })),
      appendUsageRecord(makeRecord({ id: 'c3', thinking: 'default' })),
    ]);
    const list = await loadUsageRecords();
    expect(list.map((r) => [r.id, r.thinking])).toEqual([
      ['c1', 'xhigh'],
      ['c2', 'max'],
      ['c3', 'default'],
    ]);

    await rateUsageRecord('c1', 'up');
    expect((await loadUsageRecords())[0].rating).toBe('up');
    await rateUsageRecord('c1', undefined);
    expect((await loadUsageRecords())[0].rating).toBeUndefined();
    await clearUsageRecords();
    expect(await loadUsageRecords()).toEqual([]);
  });
});

describe('usage aggregation & CSV export', () => {
  const sample: RunRecord[] = [
    makeRecord({ id: '1', source: 'chat', model: 'qwen3:8b', thinking: 'on', promptTokens: 1000, outputTokens: 200, toolCalls: 2, totalMs: 2000, tokPerSec: 40, reason: 'answer', rating: 'up' }),
    makeRecord({ id: '2', source: 'chat', model: 'qwen3:8b', thinking: 'on', promptTokens: 2000, outputTokens: 400, toolCalls: 4, totalMs: 6000, tokPerSec: 20, reason: 'max-steps', rating: 'down' }),
    makeRecord({ id: '3', source: 'automation', model: 'qwen3:8b', thinking: 'off', promptTokens: 800, outputTokens: 100, toolCalls: 3, totalMs: 1500, tokPerSec: 50, reason: 'answer', passed: true }),
    makeRecord({ id: '4', source: 'automation', model: 'qwen3:8b', thinking: 'off', promptTokens: 800, outputTokens: 100, toolCalls: 5, totalMs: 2500, tokPerSec: 50, reason: 'answer', passed: false }),
  ];

  it('groups by model x thinking and computes completion, pass, rating, and averages', () => {
    const all = aggregateUsage(sample);
    expect(all.totalRuns).toBe(4);
    expect(all.totalTokens).toBe(5400);
    expect(all.overallCompletionRate).toBe(50);
    expect(all.rows).toHaveLength(2);

    const onRow = all.rows.find((r) => r.thinking === 'on')!;
    expect(onRow.runs).toBe(2);
    expect(onRow.completionRate).toBe(50);
    expect(onRow.thumbsUpRate).toBe(50);
    expect(onRow.avgTokens).toBe(1800);
    expect(onRow.avgMs).toBe(4000);
    expect(onRow.avgToolCalls).toBe(3);
    expect(onRow.avgTokPerSec).toBe(30);

    const offRow = all.rows.find((r) => r.thinking === 'off')!;
    expect(offRow.autoPassRate).toBe(50);
    expect(offRow.thumbsUpRate).toBeNull();
    expect(offRow.avgToolCalls).toBe(4);

    // Filter by source.
    const autoOnly = aggregateUsage(sample, { source: 'automation' });
    expect(autoOnly.totalRuns).toBe(2);
    expect(autoOnly.rows).toHaveLength(1);
    expect(autoOnly.rows[0].thinking).toBe('off');
  });

  it('exports valid CSV without any PII columns and neutralizes formula injection', () => {
    const csv = usageToCsv([...sample, makeRecord({ id: '5', model: '=CMD("calc")' })]);
    const lines = csv.split('\n');
    expect(lines).toHaveLength(6);
    expect(lines[0]).toBe('id,timestamp,source,provider_kind,model,thinking,llm_calls,tool_calls,prompt_tokens,output_tokens,estimated_output,total_ms,ttft_ms,tok_per_sec,reason,passed,rating');
    expect(lines[1]).toContain('qwen3:8b,on,2,2,1000,200,false,2000');
    expect(lines[1].endsWith(',up')).toBe(true);
    expect(lines[5]).toContain('"\'=CMD(""calc"")"');
  });
});
