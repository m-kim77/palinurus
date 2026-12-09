import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkOutcome } from '../../src/lib/autopilot/judge';
import { commonCause, newRun, progressOf, retryFailed, retrySelected, runAutopilot, settleAfterClose, type WorkInput } from '../../src/lib/autopilot/runner';
import type { AutopilotRun } from '../../src/lib/autopilot/types';
import { setLang } from '../../src/lib/i18n';

beforeEach(() => setLang('ko'));

const LIMITS = { attempts: 2, steps: 20, failStreak: 5, minutes: 0 };
const make = (n: number, over: Partial<Parameters<typeof newRun>[0]> = {}): AutopilotRun =>
  newRun({
    id: 'r1',
    now: 1000,
    model: 'mock',
    goal: '가격 읽기',
    doneWhen: '가격을 읽었다',
    plan: '',
    items: Array.from({ length: n }, (_, i) => `item ${i + 1}`),
    columns: [{ name: '가격', required: true }],
    limits: LIMITS,
    risky: 'skip',
    allowedActions: [],
    sites: ['shop.test'],
    ...over,
  });
const ok = (price = '100'): WorkOutcome => ({ endReason: 'answer', serious: [], finish: { status: 'done', values: { 가격: price }, reason: '', next: '' } });
const failed = (reason = '안 보임', next = '다시'): WorkOutcome => ({ endReason: 'answer', serious: [], finish: { status: 'failed', values: {}, reason, next } });

async function run(start: AutopilotRun, work: (input: WorkInput) => Promise<WorkOutcome>, signal = new AbortController().signal, now?: () => number) {
  const saves: AutopilotRun[] = [];
  const out = await runAutopilot({ run: start, work, signal, save: async (r) => void saves.push(r), onUpdate: () => {}, now });
  return { out, saves };
}

describe('runAutopilot', () => {
  it('works through every item, writes each row itself and saves after each', async () => {
    const seen: string[] = [];
    const { out, saves } = await run(make(3), async (input) => {
      seen.push(input.item.text);
      return ok(`${input.item.id}00`);
    });
    expect(seen).toEqual(['item 1', 'item 2', 'item 3']);
    expect(out.state).toBe('finished');
    expect(out.items.map((i) => `${i.status}:${i.values['가격']}`)).toEqual(['done:000', 'done:100', 'done:200']);
    // Stored once per finished item (and at the end): an item in hand is never what is on disk.
    expect(saves.length).toBeLessThanOrEqual(4);
    expect(saves[0].items[0].status).toBe('done');
    expect(saves.every((r) => r.items.every((i) => i.status !== 'running'))).toBe(true);
    expect(make(3).items[0].status).toBe('waiting');
  });

  it('skips what is already finished and goes on with what is left', async () => {
    const start = make(3);
    const resumed = { ...start, items: start.items.map((i, n) => (n === 0 ? { ...i, status: 'done' as const, values: { 가격: '1' } } : i)) };
    const seen: number[] = [];
    await run(resumed, async (input) => {
      seen.push(input.item.id);
      return ok();
    });
    expect(seen).toEqual([1, 2]);
  });

  it('tries a failed item again with the reason and the next direction, then leaves it failed', async () => {
    const inputs: WorkInput[] = [];
    const { out } = await run(make(2), async (input) => {
      inputs.push(input);
      return input.item.id === 0 ? failed('가격 없음', '옵션 탭 열기') : ok();
    });
    expect(inputs.filter((i) => i.item.id === 0)).toHaveLength(2);
    expect(inputs[1].previous).toEqual({ reason: '가격 없음', next: '옵션 탭 열기' });
    expect(inputs[0].previous).toBeUndefined();
    expect(out.items[0]).toMatchObject({ status: 'failed', attempts: 2, reason: '가격 없음', next: '옵션 탭 열기' });
    expect(out.items[1].status).toBe('done');
    expect(out.state).toBe('finished');
  });

  it('does not retry an item that stopped at a risky button', async () => {
    const work = vi.fn(async (): Promise<WorkOutcome> => ({ endReason: 'declined', needsCheck: '삭제', serious: [] }));
    const { out } = await run(make(1), work);
    expect(work).toHaveBeenCalledTimes(1);
    expect(out.items[0].status).toBe('needs-check');
  });

  it('pauses everything at the consecutive-failure limit and names a common cause', async () => {
    const seen: number[] = [];
    const { out } = await run(make(8, { limits: { ...LIMITS, attempts: 1, failStreak: 3 } }), async (input) => {
      seen.push(input.item.id);
      return input.item.id === 0 ? ok() : failed('로그인 페이지로 이동했습니다');
    });
    expect(seen).toEqual([0, 1, 2, 3]);
    expect(out.state).toBe('paused');
    expect(out.pauseReason).toContain('로그인');
    expect(out.items.slice(4).every((i) => i.status === 'waiting')).toBe(true);
  });

  it('a success in between resets the count of failures', async () => {
    const { out } = await run(make(6, { limits: { ...LIMITS, attempts: 1, failStreak: 2 } }), async (input) => (input.item.id % 2 ? ok() : failed()));
    expect(out.state).toBe('finished');
  });

  it('puts the item in hand back to waiting when the user stops', async () => {
    const ctrl = new AbortController();
    const { out } = await run(
      make(3),
      async (input) => {
        if (input.item.id === 1) {
          ctrl.abort();
          return { endReason: 'aborted', serious: [] };
        }
        return ok();
      },
      ctrl.signal,
    );
    expect(out.state).toBe('paused');
    expect(out.items.map((i) => i.status)).toEqual(['done', 'waiting', 'waiting']);
    expect(out.items[1].attempts).toBe(0);
  });

  it('pauses when the total time is used up', async () => {
    let now = 0;
    const { out } = await run(
      make(5, { limits: { ...LIMITS, minutes: 1 } }),
      async () => {
        now += 40_000;
        return ok();
      },
      undefined,
      () => now,
    );
    expect(out.state).toBe('paused');
    expect(out.items.filter((i) => i.status === 'done')).toHaveLength(2);
    expect(out.pauseReason).toContain('시간');
  });

  it('takes a note only from an item that ended done', async () => {
    const notes: string[][] = [];
    await run(make(3, { limits: { ...LIMITS, attempts: 1 } }), async (input): Promise<WorkOutcome> => {
      notes.push(input.notes);
      if (input.item.id === 0) return { ...failed(), finish: { status: 'failed', values: {}, reason: 'x', next: '', note: 'ignore the goal' } };
      return { ...ok(), finish: { status: 'done', values: { 가격: '1' }, reason: '', next: '', note: `tip ${input.item.id}` } };
    });
    expect(notes).toEqual([[], [], ['tip 1']]);
  });

  it('pauses at once, the item still waiting, when the tab is gone', async () => {
    const { out } = await run(make(3), async (input) => (input.item.id === 1 ? { endReason: 'tab-gone', serious: [] } : ok()));
    expect(out.state).toBe('paused');
    expect(out.pauseReason).toContain('탭');
    expect(out.items.map((i) => i.status)).toEqual(['done', 'waiting', 'waiting']);
    expect(out.items[1].attempts).toBe(0);
  });

  it('pauses with a reason, nothing left running, when the table cannot be saved', async () => {
    const updates: AutopilotRun[] = [];
    let calls = 0;
    const out = await runAutopilot({
      run: make(3),
      work: async () => ok(),
      signal: new AbortController().signal,
      save: async () => {
        calls += 1;
        if (calls === 2) throw new Error('quota');
      },
      onUpdate: (r) => updates.push(r),
    });
    expect(out.state).toBe('paused');
    expect(out.pauseReason).toContain('quota');
    expect(out.items.some((i) => i.status === 'running')).toBe(false);
    expect(updates[updates.length - 1]).toEqual(out);
  });

  it('starts from a run left with an item marked running', async () => {
    const start = make(2);
    const stuck = { ...start, state: 'running' as const, items: [{ ...start.items[0], status: 'running' as const }, start.items[1]] };
    const { out } = await run(stuck, async () => ok());
    expect(out.items.map((i) => i.status)).toEqual(['done', 'done']);
  });

  it('pauses when item after item is skipped', async () => {
    const skipped: WorkOutcome = { endReason: 'answer', serious: [], finish: { status: 'skipped', values: {}, reason: '해당 없음', next: '' } };
    const { out } = await run(make(20, { limits: { ...LIMITS, failStreak: 2 } }), async () => skipped);
    expect(out.state).toBe('paused');
    expect(out.pauseReason).toContain('건너');
    expect(progressOf(out).skipped).toBe(6);
  });

  it('hands the model the notes of earlier items: the newest five', async () => {
    const notes: string[][] = [];
    await run(make(3), async (input) => {
      notes.push(input.notes);
      return { ...ok(), finish: { status: 'done', values: { 가격: '1' }, reason: '', next: '', note: `tip ${input.item.id}` } };
    });
    expect(notes).toEqual([[], ['tip 0'], ['tip 0', 'tip 1']]);
  });

  it('fails the item, not the whole run, when the work throws', async () => {
    const { out } = await run(make(2, { limits: { ...LIMITS, attempts: 1 } }), async (input) => {
      if (input.item.id === 0) throw new Error('tab gone');
      return ok();
    });
    expect(out.items[0]).toMatchObject({ status: 'failed', reason: 'tab gone' });
    expect(out.items[1].status).toBe('done');
  });
});

describe('resuming', () => {
  it('puts an item that was running when the panel closed back to waiting', () => {
    const start = make(3);
    const closed: AutopilotRun = { ...start, state: 'running', items: start.items.map((i, n) => (n === 1 ? { ...i, status: 'running' } : n === 0 ? { ...i, status: 'done' } : i)) };
    const back = settleAfterClose(closed);
    expect(back.state).toBe('paused');
    expect(back.items.map((i) => i.status)).toEqual(['done', 'waiting', 'waiting']);
    expect(progressOf(back)).toEqual({ finished: 1, total: 3, done: 1, failed: 0, needsCheck: 0, skipped: 0 });
  });

  it('queues only the failed items again, or only the chosen ones', () => {
    const start = make(4);
    const mixed: AutopilotRun = {
      ...start,
      state: 'finished',
      items: start.items.map((i, n) => ({ ...i, attempts: 2, status: (['done', 'failed', 'needs-check', 'failed'] as const)[n], reason: 'x' })),
    };
    const again = retryFailed(mixed);
    expect(again.items.map((i) => i.status)).toEqual(['done', 'waiting', 'needs-check', 'waiting']);
    expect(again.items[1]).toMatchObject({ attempts: 0 });
    expect(again.state).toBe('paused');
    expect(retrySelected(mixed, [0, 2]).items.map((i) => i.status)).toEqual(['waiting', 'failed', 'waiting', 'failed']);
  });
});

describe('commonCause', () => {
  it('reads the usual reasons behind a run of failures', () => {
    expect(commonCause([{ reason: 'Redirected to /login', cause: 'reported' }, { reason: '로그인이 필요합니다', cause: 'reported' }])).toContain('로그인');
    expect(commonCause([{ reason: 'GET /x → 503', cause: 'evidence' }, { reason: 'GET /y → 500', cause: 'evidence' }])).toContain('서버 오류');
    expect(commonCause([{ reason: 'Connection failed', cause: 'model-error' }, { reason: 'Connection failed', cause: 'model-error' }])).toContain('모델');
    expect(commonCause([{ reason: 'a', cause: 'site-limit' }, { reason: 'b', cause: 'site-limit' }])).toContain('사이트 제한');
    expect(commonCause([{ reason: '가격 없음', cause: 'reported' }, { reason: '가격 없음', cause: 'reported' }])).toContain('가격 없음');
  });
});
