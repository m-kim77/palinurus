import { describe, expect, it } from 'vitest';
import { UNOFFERED_RESULT, detailView, listView, reportButtonOf } from '../../src/lib/delegate/panel-view';
import { UNOFFERED_TOOL } from '../../src/lib/delegate/sanitize';
import { SECRET_NEEDED, SECRET_NOTE, SECRET_TOOL, diagnosis, record } from './delegate-panel-fixtures';

const done = (o = {}) => record({ state: 'done', reason: 'max-steps', outcome: 'partial', endedAt: 1_700_000_009_000, ...o });

describe('delegate list view', () => {
  it('sorts runs into running, waiting and done with the row fields', () => {
    const wait = { id: 'w', kind: 'approval' as const, reason: 'click', message: 'Click Pay?', deadline: 99 };
    const v = listView([
      record({ run: 'a', startedAt: 1 }),
      record({ run: 'b', startedAt: 2, state: 'stopping' }),
      record({ run: 'c', state: 'waiting_approval', wait }),
      record({ run: 'd', state: 'waiting_user' }),
      done({ run: 'e', endedAt: 5 }),
      done({ run: 'f', endedAt: 8 }),
    ]);
    expect(v.running.map((r) => r.run)).toEqual(['b', 'a']);
    expect(v.waiting.map((r) => r.run).sort()).toEqual(['c', 'd']);
    expect(v.done.map((r) => r.run)).toEqual(['f', 'e']);
    const a = v.running.find((r) => r.run === 'a')!;
    expect(a).toMatchObject({ requester: 'Codex', model: 'LM Studio · gemma-3-27b', stepsDone: 2, maxSteps: 20, canStop: true, group: 'running' });
    expect(v.running.find((r) => r.run === 'b')?.canStop).toBe(false);
    expect(v.waiting.find((r) => r.run === 'c')?.wait).toEqual({ kind: 'approval', reason: 'click', message: 'Click Pay?', deadline: 99 });
    expect(v.done[0]).toMatchObject({ outcome: 'partial', reason: 'max-steps', canStop: false });
  });

  it('counts omitted steps and ignores a call still running', () => {
    const r = record({ omittedSteps: 5, steps: [{ n: 6, tool: 'click', args: {}, label: 'Click', ok: true }, { n: 7, tool: 'click', args: {}, label: 'Click' }] });
    expect(listView([r]).running[0].stepsDone).toBe(6);
  });

  it('marks a stuck run with the kind only', () => {
    const row = listView([done()], () => diagnosis()).done[0];
    expect(row.blockedKind).toBe('missing-tool');
  });
});

describe('delegate detail view', () => {
  it('shows steps, plan, answer and the cancel state of each run state', () => {
    const running = detailView(record({ plan: [{ text: 'a', status: 'running' }] }));
    expect(running).toMatchObject({ state: 'running', canStop: true, reportButton: 'hidden', stepsDone: 2 });
    expect(running.steps.map((s) => [s.n, s.tool, s.ok])).toEqual([[1, 'get_page', true], [2, 'click', false]]);
    expect(running.plan).toHaveLength(1);
    expect(detailView(record({ state: 'stopping' })).canStop).toBe(false);
    const waiting = detailView(record({ state: 'waiting_user', wait: { id: 'w', kind: 'user', reason: 'captcha', message: 'Solve it', deadline: 7 } }));
    expect(waiting.wait).toEqual({ kind: 'user', reason: 'captcha', message: 'Solve it', deadline: 7 });
    expect(waiting.reportButton).toBe('hidden');
    const ok = detailView(record({ state: 'done', reason: 'answer', outcome: 'unverified', answer: 'It is 5', endedAt: 3 }));
    expect(ok).toMatchObject({ answer: 'It is 5', outcome: 'unverified', canStop: false, reportButton: 'diagnosing' });
  });

  it('has the report button by state: hidden, diagnosing, ready', () => {
    expect(reportButtonOf(record())).toBe('hidden');
    expect(reportButtonOf(done())).toBe('diagnosing');
    expect(reportButtonOf(done(), diagnosis())).toBe('ready');
    expect(reportButtonOf(done({ reason: 'aborted', outcome: 'partial' }))).toBe('hidden');
    expect(reportButtonOf(done({ reason: 'needs-user' }))).toBe('hidden');
    expect(reportButtonOf(done({ reason: 'answer', outcome: 'complete' }))).toBe('hidden');
  });

  it('gives blocked_by as a kind, a category and a label', () => {
    const d = detailView(done(), diagnosis());
    expect(d.blockedBy).toMatchObject({ kind: 'missing-tool', needed: 'save-file', neededLabel: 'save file', where: 2 });
    expect(detailView(done(), diagnosis({ kind: 'site', needed: null })).blockedBy?.neededLabel).toBeNull();
    expect(detailView(done()).blockedBy).toBeUndefined();
    expect(detailView(done()).localOnly).toBeUndefined();
  });
});

describe('local-only fields', () => {
  it('appear only under localOnly, also with an unoffered tool in the record', () => {
    const r = done({
      steps: [
        { n: 1, tool: 'get_page', args: {}, label: 'Read page', ok: true, result: 'ok' },
        { n: 2, tool: SECRET_TOOL, args: {}, label: `Call ${SECRET_TOOL}`, ok: false, result: `Unknown tool "${SECRET_TOOL}".` },
      ],
      last: `Call ${SECRET_TOOL} → error`,
    });
    const d = detailView(r, diagnosis());
    const { localOnly, ...rest } = d;
    expect(localOnly).toEqual({ neededText: SECRET_NEEDED, note: SECRET_NOTE, unofferedTools: [SECRET_TOOL] });
    const outside = JSON.stringify(rest);
    for (const secret of [SECRET_NEEDED, SECRET_NOTE, SECRET_TOOL]) expect(outside).not.toContain(secret);
    expect(d.steps[1]).toMatchObject({ tool: UNOFFERED_TOOL, label: UNOFFERED_TOOL, result: UNOFFERED_RESULT });
    const list = JSON.stringify(listView([r], () => diagnosis()));
    for (const secret of [SECRET_NEEDED, SECRET_NOTE, SECRET_TOOL]) expect(list).not.toContain(secret);
  });

  it('keeps a waiting message written after an unoffered call', () => {
    const r = record({ state: 'waiting_user', last: 'Please log in on the tab', wait: { id: 'w', kind: 'user', reason: 'login', message: 'Please log in on the tab', deadline: 1 }, steps: [{ n: 1, tool: SECRET_TOOL, args: {}, label: 'x', ok: false, result: `Unknown tool "${SECRET_TOOL}".` }] });
    const row = listView([r]).waiting[0];
    expect(row.last).toBe('Please log in on the tab');
    expect(row.wait?.message).toBe('Please log in on the tab');
    expect(listView([{ ...r, last: `Call ${SECRET_TOOL} → error` }]).waiting[0].last).toBe(`Call ${UNOFFERED_TOOL} → error`);
  });

  it('hides the report button when the diagnosis is turned off, unless one exists', () => {
    expect(reportButtonOf(done(), undefined, false)).toBe('hidden');
    expect(detailView(done(), undefined, false).reportButton).toBe('hidden');
    expect(reportButtonOf(done(), diagnosis(), false)).toBe('ready');
  });

  it('a tool added later in toolsChanges counts as offered', () => {
    const r = done({ toolsChanges: [{ at: 1, added: ['upload_file'], removed: [] }], steps: [{ n: 1, tool: 'upload_file', args: {}, label: 'Upload', ok: true }] });
    expect(detailView(r).steps[0].tool).toBe('upload_file');
  });
});
