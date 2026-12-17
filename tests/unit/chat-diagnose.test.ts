import { beforeEach, describe, expect, it, vi } from 'vitest';
import { diagnoseChatRun, diagRunOfTrace, startTrace, tracePlanFailed, traceCall, traceOffered, traceResult, wantsChatDiagnosis, withDiagnosisUsage, type ChatEndReason, type DiagnosisUsage, type RunTrace } from '../../src/lib/chat-diagnose';
import { appendUsageRecord, loadUsageRecords, upsertUsageRecord, type RunRecord } from '../../src/lib/usage/store';

const OFFERED = ['get_page', 'click', 'type'];

function traceOf(...calls: { tool: string; ok?: boolean; error?: string; args?: Record<string, unknown> }[]): RunTrace {
  let trace = startTrace(OFFERED);
  for (const c of calls) {
    const made = traceCall(trace, c.tool, c.args ?? {});
    trace = c.ok === undefined ? made.trace : traceResult(made.trace, made.n, c.ok, c.error);
  }
  return trace;
}
const wants = (reason: ChatEndReason, trace: RunTrace = traceOf(), setting?: boolean) => wantsChatDiagnosis(setting, diagRunOfTrace(trace, reason));

describe('which finished chat runs are asked about', () => {
  it('asks after max-steps, repeating and an error', () => {
    expect(wants('max-steps')).toBe(true);
    expect(wants('repeating')).toBe(true);
    expect(wants('error')).toBe(true);
  });

  it('does not ask after a stop or a decline by the user', () => {
    expect(wants('aborted')).toBe(false);
    expect(wants('declined')).toBe(false);
  });

  it('does not ask after an answer unless something shows it stalled', () => {
    expect(wants('answer')).toBe(false);
    expect(wants('answer', traceOf({ tool: 'click', ok: true }))).toBe(false);
    expect(wants('answer', traceOf({ tool: 'click', ok: false, error: 'not found' }))).toBe(true);
    // A failure the run got past is not a stall: only the last call counts.
    expect(wants('answer', traceOf({ tool: 'click', ok: false }, { tool: 'click', ok: true }))).toBe(false);
    expect(wants('answer', tracePlanFailed(traceOf()))).toBe(true);
  });

  it('never asks when the diagnoseStuck setting is off, and asks when it is on or unset', () => {
    expect(wants('max-steps', traceOf(), false)).toBe(false);
    expect(wants('max-steps', traceOf(), true)).toBe(true);
    expect(wants('max-steps', traceOf(), undefined)).toBe(true);
  });
});

describe('the run trace', () => {
  it('numbers calls, records results without changing earlier traces, and counts tools added mid-run as offered', () => {
    const empty = startTrace(OFFERED);
    const a = traceCall(empty, 'click', { ref: 1 });
    const b = traceCall(a.trace, 'type', {});
    expect([a.n, b.n]).toEqual([1, 2]);
    expect(empty.steps).toEqual([]);
    const done = traceResult(b.trace, 2, false, 'boom');
    expect(done.steps).toEqual([{ n: 1, tool: 'click', args: { ref: 1 } }, { n: 2, tool: 'type', args: {}, ok: false, error: 'boom' }]);
    expect(traceOffered(done, ['fill_form', 'click']).offered).toEqual([...OFFERED, 'fill_form']);
    expect(diagRunOfTrace(done, 'error')).toMatchObject({ reason: 'error', offeredTools: OFFERED });
  });
});

describe('diagnoseChatRun', () => {
  const connection = { kind: 'openai', local: false, model: 'mock-model' };
  const reply = (text: string) => ({ chat: vi.fn(async () => ({ content: text, toolCalls: [] })) });

  it('masks the run secrets out of the question it sends', async () => {
    const trace = traceOf({ tool: 'type', ok: false, error: 'field rejected hunter2-secret', args: { text: 'hunter2-secret' } });
    const client = reply('{"kind": "unknown", "needed": "", "needed_text": "", "where": 1, "note": ""}');
    await diagnoseChatRun({ run: diagRunOfTrace(trace, 'max-steps'), client, signal: new AbortController().signal, version: '1.2.3', connection, scrub: [], mask: (s) => s.split('hunter2-secret').join('[secret]') });
    const [messages] = client.chat.mock.calls[0] as unknown as [{ role: string; content: string }[]];
    expect(messages[0].content).not.toContain('hunter2-secret');
  });

  it('asks once with no tools and builds a report from closed values only', async () => {
    const trace = traceOf({ tool: 'click', ok: false, error: 'Element 7 not found on https://secret.example/page', args: { ref: 7 } });
    const client = reply('{"kind": "tool-misuse", "needed": "", "needed_text": "", "where": 1, "note": "picked a wrong ref on https://secret.example"}');
    const report = await diagnoseChatRun({ run: diagRunOfTrace(trace, 'max-steps'), client, signal: new AbortController().signal, version: '1.2.3', connection, scrub: ['Buy the red shoes', 'I could not click it'] });
    expect(client.chat).toHaveBeenCalledTimes(1);
    const [messages, tools] = client.chat.mock.calls[0] as unknown as [{ role: string; content: string }[], unknown[]];
    expect(tools).toEqual([]);
    expect(messages).toHaveLength(1);
    expect(report?.kind).toBe('tool-misuse');
    expect(report?.title).toBe('[tool-misuse] stuck run');
    expect(report?.body).toContain('Palinurus stuck report. Nothing was sent');
    expect(report?.body).toContain('- Version: 1.2.3');
    // The model's own words, the request, the answer and addresses never reach the report.
    for (const leak of ['secret.example', 'picked a wrong ref', 'red shoes', 'could not click']) expect(report?.body).not.toContain(leak);
  });

  it('still gives a report (kind unknown, with the record\'s evidence) when the model cannot answer', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = { chat: vi.fn(async () => { throw new Error('connection refused at http://localhost:1234'); }) };
    const trace = traceOf({ tool: 'click', ok: false, error: 'x' });
    const report = await diagnoseChatRun({ run: diagRunOfTrace(trace, 'error'), client, signal: new AbortController().signal, version: '1', connection, scrub: [] });
    expect(report?.kind).toBe('unknown');
    expect(report?.body).not.toContain('localhost');
  });

  it('asks nothing for a run that is not stuck, and gives nothing back when stopped meanwhile', async () => {
    const client = reply('{}');
    expect(await diagnoseChatRun({ run: diagRunOfTrace(traceOf(), 'answer'), client, signal: new AbortController().signal, version: '1', connection, scrub: [] })).toBeNull();
    expect(client.chat).not.toHaveBeenCalled();

    const stop = new AbortController();
    const slow = { chat: vi.fn(async () => { stop.abort(); return { content: '{"kind":"model","needed":"","needed_text":"","where":0,"note":""}', toolCalls: [] }; }) };
    expect(await diagnoseChatRun({ run: diagRunOfTrace(traceOf(), 'max-steps'), client: slow, signal: stop.signal, version: '1', connection, scrub: [] })).toBeNull();
  });

  it('stops the question after its time limit', async () => {
    vi.useFakeTimers();
    try {
      const client = { chat: vi.fn((_m: unknown, _t: unknown, signal?: AbortSignal) => new Promise<never>((_, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted'))))) };
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const pending = diagnoseChatRun({ run: diagRunOfTrace(traceOf(), 'max-steps'), client: client as never, signal: new AbortController().signal, version: '1', connection, scrub: [], limitMs: 50 });
      await vi.advanceTimersByTimeAsync(60);
      expect((await pending)?.kind).toBe('unknown');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the diagnosis question is part of the chat run\'s usage (delegate-task §4.8, §6.1)', () => {
  const connection = { kind: 'openai', local: false, model: 'mock-model' };
  const runRecord = (): RunRecord => ({ id: 'run-1', at: 1_700_000_000_000, source: 'chat', providerKind: 'openai', model: 'mock-model', thinking: 'default', llmCalls: 4, toolCalls: 3, promptTokens: 1000, outputTokens: 200, totalMs: 9000, tokPerSec: 30, reason: 'max-steps' });
  let mem: Record<string, unknown>;
  beforeEach(() => {
    mem = {};
    vi.stubGlobal('chrome', { storage: { local: { get: async (k: string) => ({ [k]: mem[k] }), set: async (o: Record<string, unknown>) => Object.assign(mem, o), remove: async (k: string) => { delete mem[k]; } } } });
  });

  it('reports what the one question cost, with the model\'s own counts', async () => {
    const onUsage = vi.fn();
    const client = { chat: vi.fn(async () => ({ content: '{"kind":"model","needed":"","needed_text":"","where":0,"note":""}', toolCalls: [], promptTokens: 120, outputTokens: 30 })) };
    await diagnoseChatRun({ run: diagRunOfTrace(traceOf(), 'max-steps'), client, signal: new AbortController().signal, version: '1', connection, scrub: [], onUsage });
    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(onUsage.mock.calls[0][0]).toMatchObject({ modelCalls: 1, promptTokens: 120, outputTokens: 30 });
    expect(onUsage.mock.calls[0][0].modelMs).toBeGreaterThanOrEqual(0);
  });

  it('reports it also when the run was stopped while the question was out (the tokens were spent)', async () => {
    const onUsage = vi.fn();
    const stop = new AbortController();
    const client = { chat: vi.fn(async () => { stop.abort(); return { content: '{}', toolCalls: [], promptTokens: 50, outputTokens: 5 }; }) };
    expect(await diagnoseChatRun({ run: diagRunOfTrace(traceOf(), 'max-steps'), client, signal: stop.signal, version: '1', connection, scrub: [], onUsage })).toBeNull();
    expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({ modelCalls: 1, promptTokens: 50, outputTokens: 5 }));
  });

  it('says nothing when the question was not asked or never got an answer', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const onUsage = vi.fn();
    const quiet = { chat: vi.fn(async () => ({ content: '{}', toolCalls: [] })) };
    await diagnoseChatRun({ run: diagRunOfTrace(traceOf(), 'answer'), client: quiet, signal: new AbortController().signal, version: '1', connection, scrub: [], onUsage });
    const broken = { chat: vi.fn(async () => { throw new Error('down'); }) };
    await diagnoseChatRun({ run: diagRunOfTrace(traceOf(), 'error'), client: broken, signal: new AbortController().signal, version: '1', connection, scrub: [], onUsage });
    expect(onUsage).not.toHaveBeenCalled();
  });

  it('adds the question to the run\'s own record: same id, source chat, no new record', async () => {
    const usage: DiagnosisUsage = { modelCalls: 1, modelMs: 800, promptTokens: 120, outputTokens: 30 };
    const withIt = withDiagnosisUsage(runRecord(), usage);
    expect(withIt).toMatchObject({ id: 'run-1', source: 'chat', llmCalls: 5, toolCalls: 3, promptTokens: 1120, outputTokens: 230, totalMs: 9800, tokPerSec: 30 });
    // Nothing is edited in place.
    expect(runRecord().llmCalls).toBe(4);

    // The run is written when it ends; the question's cost is merged into that record later.
    await appendUsageRecord(runRecord());
    await upsertUsageRecord(withIt);
    const stored = await loadUsageRecords();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ id: 'run-1', source: 'chat', llmCalls: 5, promptTokens: 1120, outputTokens: 230, totalMs: 9800 });
  });

  it('keeps a rating given between the run and the question', async () => {
    await appendUsageRecord({ ...runRecord(), rating: 'down' });
    await upsertUsageRecord(withDiagnosisUsage(runRecord(), { modelCalls: 1, modelMs: 10, promptTokens: 1, outputTokens: 1 }));
    expect((await loadUsageRecords())[0].rating).toBe('down');
  });
});
