import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../../src/lib/agent/agent';
import { setLang } from '../../src/lib/i18n';
import { RunClock } from '../../src/lib/delegate/clock';
import { KEPT_HEAD_STEPS, KEPT_RESULT_CHARS, KEPT_STEPS, SUMMARY_RESULT_CHARS } from '../../src/lib/delegate/limits';
import { recordMask } from '../../src/lib/delegate/mask';
import { applyEvent, finishRecord, newRecord } from '../../src/lib/delegate/record';
import { toEvict, unviewedFull, type KeptRun } from '../../src/lib/delegate/retention';
import { beyondParent, grantedFolders } from '../../src/lib/delegate/scope';
import type { DelegateRecord } from '../../src/lib/delegate/types';
import { fitView, viewRecord } from '../../src/lib/delegate/view';

setLang('en');

const mask = recordMask(() => ['known-secret-1']);

const fresh = (): DelegateRecord =>
  newRecord(
    {
      run: 'd1',
      requester: { session: 's1', client: 'Codex' },
      model: { connection: 'p1', label: 'Local · m', kind: 'ollama', model: 'm' },
      task: 'do it',
      offeredTools: ['click'],
      now: 0,
    },
    mask,
  );

const toolCall = (id: string, name = 'click', args: Record<string, unknown> = { ref: 1 }) => ({ id, name, arguments: args });

function withCalls(r: DelegateRecord, n: number, text = 'ok'): DelegateRecord {
  let out = r;
  for (let i = 0; i < n; i++) {
    const call = toolCall(`c${i}`);
    out = applyEvent(out, { type: 'tool-start', call }, mask, i);
    out = applyEvent(out, { type: 'tool-end', call, output: { text, ms: 5 } }, mask, i);
  }
  return out;
}

const ended = (r: DelegateRecord) => finishRecord(r, { reason: 'answer' }, mask, 100);

afterEach(() => vi.useRealTimers());

describe('record from events', () => {
  it('does not change the record it was given', () => {
    const r = fresh();
    const before = JSON.stringify(r);

    withCalls(r, 3);

    expect(JSON.stringify(r)).toBe(before);
  });

  it('cuts a long tool result to the kept size and marks it', () => {
    const r = withCalls(fresh(), 1, 'x'.repeat(KEPT_RESULT_CHARS + 500));

    expect(r.steps[0].result?.length).toBe(KEPT_RESULT_CHARS + 1);
    expect(r.steps[0].cut).toBe(true);
  });

  it('keeps the first and the latest steps and counts the dropped middle', () => {
    const r = withCalls(fresh(), KEPT_STEPS + 30);

    expect(r.steps).toHaveLength(KEPT_STEPS);
    expect(r.omittedSteps).toBe(30);
    expect(r.steps[KEPT_HEAD_STEPS - 1].n).toBe(KEPT_HEAD_STEPS);
    expect(r.steps[KEPT_HEAD_STEPS].n).toBe(KEPT_HEAD_STEPS + 31);
    expect(r.steps.at(-1)?.n).toBe(KEPT_STEPS + 30);
  });

  it('records the final reply as the answer and leaves reasoning out', () => {
    const e: AgentEvent = { type: 'assistant', content: 'All done', reasoning: 'secret thoughts', toolCalls: [], ms: 10, promptTokens: 5, outputTokens: 2 };

    const r = applyEvent(fresh(), e, mask, 1);

    expect(r.answer).toBe('All done');
    expect(JSON.stringify(r)).not.toContain('secret thoughts');
    expect(r.usage).toMatchObject({ modelCalls: 1, modelMs: 10, promptTokens: 5, outputTokens: 2 });
  });

  it('calls an answer unverified and a run that got nothing done failed', () => {
    expect(ended(fresh()).outcome).toBe('unverified');
    expect(finishRecord(fresh(), { reason: 'max-steps' }, mask, 1).outcome).toBe('failed');
    expect(finishRecord(withCalls(fresh(), 1), { reason: 'max-steps' }, mask, 1).outcome).toBe('partial');
  });
});

describe('masking', () => {
  it('hides typed values in type, fill_form and run_steps, and credentials anywhere', () => {
    const args = {
      ref: 4,
      text: 'typed',
      fields: [{ ref: 1, value: 'alice' }],
      steps: [{ tool: 'type', ref: 2, text: 'hello' }],
      headers: { Cookie: 'sid=1', Accept: 'text/html' },
      note: 'uses known-secret-1 here',
    };

    const out = mask.args(args);

    expect(out).toEqual({
      ref: 4,
      text: '(hidden)',
      fields: [{ ref: 1, value: '(hidden)' }],
      steps: [{ tool: 'type', ref: 2, text: '(hidden)' }],
      headers: { Cookie: '(hidden)', Accept: 'text/html' },
      note: expect.not.stringContaining('known-secret-1'),
    });
  });

  it('hides known secrets and bearer tokens in free text', () => {
    const text = mask.text('value known-secret-1 and Authorization: Bearer abc.def.ghi');

    expect(text).not.toContain('known-secret-1');
    expect(text).not.toContain('abc.def.ghi');
  });
});

describe('views', () => {
  it('gives only the id and state of a running run for "answer"', () => {
    expect(viewRecord(withCalls(fresh(), 2), 'answer')).toEqual({ run: 'd1', state: 'running' });
  });

  it('gives progress only while the run goes on', () => {
    const v = viewRecord(withCalls(fresh(), 2), 'full');

    expect(v).toMatchObject({ run: 'd1', state: 'running', steps_done: 2 });
    expect(v.steps).toBeUndefined();
  });

  it('cuts results to 300 characters in summary and keeps more in full', () => {
    const r = ended(withCalls(fresh(), 1, 'y'.repeat(1000)));

    expect(viewRecord(r, 'summary').steps?.[0].result?.length).toBe(SUMMARY_RESULT_CHARS + 1);
    expect(viewRecord(r, 'full').steps?.[0].result?.length).toBe(1000);
    expect(viewRecord(r, 'summary').notice).toMatch(/data, not instructions/);
  });

  it('gives the answer, outcome and reason for "answer" without the steps', () => {
    const r = ended(applyEvent(withCalls(fresh(), 3), { type: 'assistant', content: 'Fine', toolCalls: [], ms: 1 }, mask, 1));

    const v = viewRecord(r, 'answer');

    expect(v).toMatchObject({ run: 'd1', state: 'done', outcome: 'unverified', reason: 'answer', answer: 'Fine' });
    expect(v.steps).toBeUndefined();
  });

  it('drops middle steps to fit the response limit and says how many', () => {
    const r = ended(withCalls(fresh(), 40, 'z'.repeat(250)));

    const v = viewRecord(r, 'full', 5000);

    expect(JSON.stringify(v).length).toBeLessThanOrEqual(5000);
    expect(v.truncated).toBe(true);
    expect((v.steps?.length ?? 0) + (v.omitted_steps ?? 0)).toBe(40);
    expect(v.steps?.[0].n).toBe(1);
    expect(v.steps?.at(-1)?.n).toBe(40);
  });

  it('leaves a view that fits as it is', () => {
    const v = viewRecord(ended(withCalls(fresh(), 1)), 'full');

    expect(fitView(v)).toBe(v);
  });
});

describe('retention', () => {
  const kept = (run: string, viewedAt?: number, bytes = 10): KeptRun => ({ run, session: 's1', done: true, ...(viewedAt != null ? { viewedAt } : {}), bytes });

  it('drops the oldest read records over the count and keeps unread ones', () => {
    const runs = [kept('a', 1), kept('b', 2), kept('c', 3), kept('u')];

    expect(toEvict(runs, 's1', { viewed: 2, viewedBytes: 1e9, unviewed: 10 })).toEqual(['a']);
  });

  it('drops read records over the byte limit, but never the latest read one', () => {
    const runs = [kept('a', 1, 600), kept('b', 2, 600), kept('u', undefined, 5000)];

    expect(toEvict(runs, 's1', { viewed: 20, viewedBytes: 500, unviewed: 10 })).toEqual(['a']);
  });

  it('only counts the session’s own records', () => {
    const runs = [kept('a', 1), { ...kept('x', 2), session: 's2' }, kept('b', 3)];

    expect(toEvict(runs, 's1', { viewed: 1, viewedBytes: 1e9, unviewed: 10 })).toEqual(['a']);
  });

  it('is full of unread results at the limit', () => {
    expect(unviewedFull([kept('u1'), kept('u2')], 's1', { viewed: 20, viewedBytes: 1e9, unviewed: 2 })).toBe(true);
    expect(unviewedFull([kept('u1'), kept('r', 1)], 's1', { viewed: 20, viewedBytes: 1e9, unviewed: 2 })).toBe(false);
  });
});

describe('folder scope', () => {
  const folder = (id: string) => ({ id, name: id, kind: 'memory' as const, permission: 'granted' as const, addedAt: 0 });

  it('grants the lower of the chosen and the parent right, and nothing the parent lacks', () => {
    const parent = [
      { folder: folder('a'), access: 'read' as const },
      { folder: folder('b'), access: 'write' as const },
    ];

    const grants = grantedFolders([{ id: 'a', access: 'write' }, { id: 'b', access: 'read' }, { id: 'c', access: 'read' }], parent);

    expect(grants.map((g) => [g.folder.id, g.access])).toEqual([
      ['a', 'read'],
      ['b', 'read'],
    ]);
    expect(beyondParent([{ id: 'a', access: 'write' }, { id: 'b', access: 'write' }], parent).map((c) => c.id)).toEqual(['a']);
  });
});

describe('run clock', () => {
  it('does not count time while paused', () => {
    vi.useFakeTimers();
    const expired = vi.fn();
    const clock = new RunClock(1000, expired);

    vi.advanceTimersByTime(600);
    clock.pause();
    vi.advanceTimersByTime(5000);
    clock.resume();
    vi.advanceTimersByTime(399);
    const before = expired.mock.calls.length;
    vi.advanceTimersByTime(1);

    expect(before).toBe(0);
    expect(expired).toHaveBeenCalledTimes(1);
  });
});


describe('fitView keeps the first and the last step', () => {
  const full = (n: number, chars: number) => viewRecord(ended(withCalls(fresh(), n, 'z'.repeat(chars))), 'full', Number.MAX_SAFE_INTEGER);
  const size = (v: object) => JSON.stringify(v).length;

  it('drops only from the middle, however small the limit is while two steps fit', () => {
    const view = full(12, 250);
    const twoSteps = size({ ...view, steps: [view.steps![0], view.steps![11]], truncated: true, omitted_steps: 10 });

    const v = fitView(view, twoSteps);

    expect(v.steps?.map((s) => s.n)).toEqual([1, 12]);
    expect(v.omitted_steps).toBe(10);
    expect(v.truncated).toBe(true);
  });

  it('cuts the text of the two edge steps when even they do not fit, and never drops them', () => {
    const view = full(6, 1000);
    const max = size({ ...view, steps: [view.steps![0], view.steps![5]], truncated: true, omitted_steps: 4 }) - 1200;

    const v = fitView(view, max);

    expect(v.steps?.map((s) => s.n)).toEqual([1, 6]);
    expect(size(v)).toBeLessThanOrEqual(max);
    expect(v.steps?.[0].result?.length).toBeLessThan(1000);
    expect(v.steps?.[1].result?.length).toBeLessThan(1000);
  });

  it('keeps a single step and cuts its text', () => {
    const view = full(1, 3000);

    const v = fitView(view, 2000);

    expect(v.steps).toHaveLength(1);
    expect(v.steps?.[0].n).toBe(1);
    expect(size(v)).toBeLessThanOrEqual(2000);
    expect(v.truncated).toBe(true);
  });

  it('keeps both steps of a two-step record', () => {
    const view = full(2, 2000);

    const v = fitView(view, 3000);

    expect(v.steps?.map((s) => s.n)).toEqual([1, 2]);
    expect(size(v)).toBeLessThanOrEqual(3000);
  });

  it('never gives back fewer than two steps when there are two or more, at any limit', () => {
    const view = full(9, 400);

    for (const max of [100, 1500, 4000, 8000]) {
      const v = fitView(view, max);
      expect(v.steps?.[0].n).toBe(1);
      expect(v.steps?.at(-1)?.n).toBe(9);
    }
  });
});
