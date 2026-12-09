import { beforeEach, describe, expect, it } from 'vitest';
import { judgeItem, readFinishArgs, type WorkOutcome } from '../../src/lib/autopilot/judge';
import type { ResultColumn } from '../../src/lib/autopilot/types';
import { setLang } from '../../src/lib/i18n';

beforeEach(() => setLang('ko'));

const columns: ResultColumn[] = [
  { name: '가격', required: true },
  { name: '비고', required: false },
];
const outcome = (over: Partial<WorkOutcome> = {}): WorkOutcome => ({ endReason: 'answer', serious: [], ...over });
const done = (values: Record<string, string>) => ({ status: 'done' as const, values, reason: '', next: '' });

describe('readFinishArgs', () => {
  it('does not take a skip without a reason', () => {
    expect(readFinishArgs({ status: 'skipped' }, columns).ok).toBe(false);
    expect(readFinishArgs({ status: 'skipped', reason: '이미 처리됨' }, columns).ok).toBe(true);
  });

  it('reads a well-formed call and keeps only the declared columns', () => {
    const r = readFinishArgs({ status: 'done', values: { 가격: ' 1,200 ', 재고: '3', 비고: 7 }, reason: 'ok', next_try: '' }, columns);
    expect(r).toEqual({ ok: true, finish: { status: 'done', values: { 가격: '1,200', 비고: '7' }, reason: 'ok', next: '', note: '' } });
  });

  it('refuses an unknown status, so the model can call again', () => {
    const r = readFinishArgs({ status: 'ok' }, columns);
    expect(r.ok).toBe(false);
  });

  it('cuts very long values', () => {
    const r = readFinishArgs({ status: 'done', values: { 가격: 'x'.repeat(5000) } }, columns);
    expect(r.ok && r.finish.values['가격'].length).toBe(500);
  });
});

describe('judgeItem', () => {
  it('accepts done when every required column has a value and nothing went wrong', () => {
    expect(judgeItem(outcome({ finish: done({ 가격: '1200' }) }), columns)).toMatchObject({ status: 'done', values: { 가격: '1200' } });
  });

  it('fails done with a required column left empty: the model’s word is not enough', () => {
    const j = judgeItem(outcome({ finish: done({ 비고: 'x' }) }), columns);
    expect(j).toMatchObject({ status: 'failed', cause: 'missing' });
    expect(j.reason).toContain('가격');
  });

  it('fails done when a 5xx or an uncaught error was collected during the item', () => {
    const j = judgeItem(outcome({ finish: done({ 가격: '1' }), serious: ['GET /api → 500'] }), columns);
    expect(j).toMatchObject({ status: 'failed', cause: 'evidence' });
    expect(j.reason).toContain('500');
  });

  it('keeps the model’s reason and next direction when it reports a failure', () => {
    const j = judgeItem(outcome({ finish: { status: 'failed', values: {}, reason: '가격이 안 보임', next: '탭을 눌러 보기' } }), columns);
    expect(j).toMatchObject({ status: 'failed', cause: 'reported', reason: '가격이 안 보임', next: '탭을 눌러 보기' });
  });

  it('passes a skip through', () => {
    expect(judgeItem(outcome({ finish: { status: 'skipped', values: {}, reason: '품절', next: '' } }), columns)).toMatchObject({ status: 'skipped', reason: '품절' });
  });

  it('marks an item stopped at a risky button as needing a look, whatever the model said', () => {
    const j = judgeItem(outcome({ endReason: 'declined', needsCheck: '결제하기', finish: done({ 가격: '1' }) }), columns);
    expect(j.status).toBe('needs-check');
    expect(j.reason).toContain('결제하기');
  });

  it('fails an item that ran out of steps, went in circles, left the sites, lost the model, or never called finish_item', () => {
    expect(judgeItem(outcome({ endReason: 'max-steps' }), columns)).toMatchObject({ status: 'failed', cause: 'limit' });
    expect(judgeItem(outcome({ endReason: 'repeating' }), columns)).toMatchObject({ status: 'failed', cause: 'limit' });
    expect(judgeItem(outcome({ endReason: 'site-limit', error: 'outside the allowed sites' }), columns)).toMatchObject({ status: 'failed', cause: 'site-limit' });
    expect(judgeItem(outcome({ endReason: 'error', error: 'Connection failed' }), columns)).toMatchObject({ status: 'failed', cause: 'model-error', reason: 'Connection failed' });
    expect(judgeItem(outcome(), columns)).toMatchObject({ status: 'failed', cause: 'reported' });
  });

  it('fails an item the user refused in the confirm bar', () => {
    expect(judgeItem(outcome({ endReason: 'declined' }), columns)).toMatchObject({ status: 'failed', cause: 'declined' });
  });
});

describe('a try that ran out of time', () => {
  it('is a failure of the limit kind, whatever the model had said', () => {
    const j = judgeItem(outcome({ endReason: 'timeout', finish: undefined }), columns);
    expect(j).toMatchObject({ status: 'failed', cause: 'limit' });
    expect(j.reason).toContain('시간');
  });
});
