import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatResult, LLMClient } from '../../src/lib/providers/types';
import { setLang } from '../../src/lib/i18n';
import { answer, baseSettings, call, fakeTabs, scripted, type Reply } from './delegate-fakes';
import { SECRET_NOTE, SECRET_NEEDED } from './delegate-panel-fixtures';
import { USAGE_STORAGE_KEY, type RunRecord } from '../../src/lib/usage/store';

let mem: Record<string, unknown> = {};
vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, attach: async () => {}, sendCommand: async () => ({}) },
  tabs: { onCreated: { addListener: () => {} } },
  storage: {
    local: {
      get: async (k: string) => ({ [k]: mem[k] }),
      set: async (o: Record<string, unknown>) => Object.assign(mem, o),
      remove: async (k: string) => {
        delete mem[k];
      },
    },
  },
});
vi.mock('../../src/lib/autoallow/store', () => ({
  autoAllow: { check: vi.fn(async () => ({ allow: false, reason: 'off' })) },
}));

const { DelegateManager } = await import('../../src/lib/delegate/manager');
const { usageRecordOf } = await import('../../src/lib/delegate/usage');
const { applyEvent, newRecord } = await import('../../src/lib/delegate/record');
const { recordMask } = await import('../../src/lib/delegate/mask');
const { readerUsageRecorder } = await import('../../src/lib/agent/ask-tool');
const { runDelegateCall } = await import('../../src/lib/bridge/delegate');
const { reportOfRun, buildIssueLink } = await import('../../src/lib/delegate/report');
type Deps = import('../../src/lib/delegate/manager').DelegateDeps;
type Settings = import('../../src/lib/settings-store').Settings;
type DelegateRecord = import('../../src/lib/delegate/types').DelegateRecord;
type Diagnosis = import('../../src/lib/delegate/diagnose').Diagnosis;

setLang('en');
beforeEach(() => {
  mem = {};
});
afterEach(() => {
  vi.useRealTimers();
});

const MIN = 60_000;
const DIAGNOSIS_JSON = JSON.stringify({ kind: 'missing-tool', needed: 'save-file', needed_text: SECRET_NEEDED, where: 1, note: SECRET_NOTE });
const diagReply = (content = DIAGNOSIS_JSON): ChatResult => ({ content, toolCalls: [], promptTokens: 70, outputTokens: 30 });

interface UsageCall {
  record: DelegateRecord;
  diagnosis?: Diagnosis;
}

function setup(replies: Reply[], opts: { settings?: Settings; user?: Deps['user']; onChange?: Deps['onChange']; page?: Parameters<typeof fakeTabs>[0] } = {}) {
  const usage: UsageCall[] = [];
  const client = scripted(replies);
  const manager = new DelegateManager({
    settings: async () => opts.settings ?? baseSettings({ diagnoseStuck: true }),
    tabs: fakeTabs(opts.page),
    user: opts.user ?? { ask: async () => 'once' as const },
    client: () => client,
    identity: async () => [],
    onChange: opts.onChange,
    usage: async (record, diagnosis) => {
      usage.push({ record, ...(diagnosis ? { diagnosis } : {}) });
    },
  });
  const start = async (over: { maxSteps?: number } = {}) => {
    const res = await manager.start({ requester: { session: 's1', client: 'Claude Code' }, connection: 'p1', task: 'Find the deadline', vault: async () => ({ vault: undefined, vaultLocked: false }), ...over });
    if (!res.ok) throw new Error(res.error);
    return res.record;
  };
  const finished = async (run: string) => {
    await vi.waitFor(() => expect(manager.records().find((r) => r.run === run)?.state).toBe('done'));
    return manager.wait('s1', run, { timeoutMs: 300_000 });
  };
  return { manager, client, usage, start, finished };
}

describe('the run’s usage record is written as the run goes', () => {
  it('writes after each model step and once more when the run ends, always for the same run', async () => {
    const { start, finished, usage } = setup([call('get_page'), call('get_page', { x: 1 }), answer('done')], { settings: baseSettings({ diagnoseStuck: false }) });
    const rec = await start();

    const done = await finished(rec.run);

    const calls = usage.map((u) => u.record.usage.modelCalls);
    expect(calls).toEqual([...calls].sort((a, b) => a - b));
    expect(new Set(calls)).toEqual(new Set([1, 2, 3]));
    expect(usage.every((u) => u.record.run === rec.run)).toBe(true);
    expect(usage.at(-1)?.record).toBe(done);
    expect(usage.at(-1)?.record.state).toBe('done');
    expect(usage.slice(0, -1).every((u) => u.record.state !== 'done')).toBe(true);
    expect(usage.every((u) => u.diagnosis === undefined)).toBe(true);
  });

  it('writes the default record as a delegate run into the usage store, one record however often it is written', async () => {
    const manager = new DelegateManager({
      settings: async () => baseSettings({ diagnoseStuck: false }),
      tabs: fakeTabs(),
      user: { ask: async () => 'once' as const },
      client: () => scripted([call('get_page'), answer('done')]),
    });
    const res = await manager.start({ requester: { session: 's1', client: 'Claude Code' }, connection: 'p1', task: 'x', vault: async () => ({ vault: undefined, vaultLocked: false }) });
    if (!res.ok) throw new Error(res.error);
    await vi.waitFor(() => expect(manager.records()[0]?.state).toBe('done'));

    await vi.waitFor(() => expect((mem[USAGE_STORAGE_KEY] as RunRecord[] | undefined)?.some((r) => r.final)).toBe(true));
    const stored = mem[USAGE_STORAGE_KEY] as RunRecord[];
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ source: 'delegate', llmCalls: 2, reason: 'answer', final: true });
  });

  it('leaves the time spent waiting for the user out of the run’s time', async () => {
    vi.useFakeTimers();
    let allow: (c: 'once') => void = () => undefined;
    const ask = vi.fn(() => new Promise<'once'>((resolve) => (allow = resolve)));
    const { manager, start, usage } = setup([call('evaluate_js', { expression: '1' }), answer('done')], { user: { ask }, settings: baseSettings({ toolGroups: { dev: true }, diagnoseStuck: false }) });
    const rec = await start();

    await manager.wait('s1', rec.run, { timeoutMs: 300_000 });
    await vi.advanceTimersByTimeAsync(5 * MIN);
    allow('once');
    await vi.advanceTimersByTimeAsync(10);
    const done = await manager.wait('s1', rec.run, { timeoutMs: 300_000 });

    expect(done?.state).toBe('done');
    expect(done?.waitedMs).toBeGreaterThanOrEqual(5 * MIN);
    const written = usageRecordOf(usage.at(-1)!.record);
    expect(written.totalMs).toBeLessThan(MIN);
  });

  it('counts a wait still open when the run is stopped', async () => {
    vi.useFakeTimers();
    const ask = vi.fn(() => new Promise<'once'>(() => undefined));
    const { manager, start } = setup([call('evaluate_js', { expression: '1' })], { user: { ask }, settings: baseSettings({ toolGroups: { dev: true }, diagnoseStuck: false }) });
    const rec = await start();
    await manager.wait('s1', rec.run, { timeoutMs: 300_000 });
    await vi.advanceTimersByTimeAsync(3 * MIN);

    await manager.stop('s1', rec.run);
    await vi.advanceTimersByTimeAsync(10);
    const done = await manager.wait('s1', rec.run, { timeoutMs: 300_000 });

    expect(done?.reason).toBe('aborted');
    expect(done?.waitedMs).toBeGreaterThanOrEqual(3 * MIN);
  });
});

describe('the split call and the reader inside a delegated run', () => {
  it('counts the planning call in the run’s usage, tokens included', () => {
    const mask = recordMask(() => []);
    const r0 = newRecord({ run: 'd1', requester: { session: 's', client: 'Codex' }, model: { connection: 'p1', label: 'L', kind: 'openai', model: 'm' }, task: 't', offeredTools: [], now: 0 }, mask);

    const r1 = applyEvent(r0, { type: 'plan', steps: ['a', 'b'], ms: 400, promptTokens: 120, outputTokens: 30 }, mask, 1);

    expect(r1.usage).toMatchObject({ modelCalls: 1, modelMs: 400, promptTokens: 120, outputTokens: 30 });
    expect(usageRecordOf(r1)).toMatchObject({ llmCalls: 1, promptTokens: 120, outputTokens: 30 });
  });

  it('records a reader call (ask_page) of a delegated run as the delegate source, apart from the run’s own totals', async () => {
    await readerUsageRecorder('delegate')({ calls: 2, promptTokens: 50, outputTokens: 9, providerKind: 'openai', model: 'm', thinking: 'default', ms: 800 } as never);

    const stored = mem[USAGE_STORAGE_KEY] as RunRecord[];
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ source: 'delegate', reason: 'reader', llmCalls: 2, promptTokens: 50 });
  });

  it('gives the run’s ask_page the delegate recorder: a real ask_page call lands in the store as delegate', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'x' } }], usage: { prompt_tokens: 11, completion_tokens: 4 } }), { status: 200, headers: { 'content-type': 'application/json' } })),
    );
    try {
      const { start, finished } = setup([call('ask_page', { question: 'when is the deadline?' }), answer('done')], {
        settings: baseSettings({ diagnoseStuck: false }),
        page: { methods: { fullText: () => ({ text: 'The deadline is 3 March.', start: 0, total: 24 }) } },
      });
      const rec = await start();
      await finished(rec.run);

      await vi.waitFor(() => expect((mem[USAGE_STORAGE_KEY] as RunRecord[] | undefined)?.some((r) => r.reason === 'reader')).toBe(true));
      const readers = (mem[USAGE_STORAGE_KEY] as RunRecord[]).filter((r) => r.reason === 'reader');
      expect(readers.length).toBeGreaterThan(0);
      expect(readers.every((r) => r.source === 'delegate')).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      vi.stubGlobal('chrome', (globalThis as { chrome?: unknown }).chrome);
    }
  });
});

describe('the stuck diagnosis', () => {
  const stuck = (extra: Reply[] = []): Reply[] => [call('get_page'), ...extra];

  it('asks the model once, with no tools, after a run that did not finish, and keeps the answer for the panel', async () => {
    const seen: { tools: number }[] = [];
    const inner = scripted([call('get_page'), diagReply()]);
    const chat = inner.chat.bind(inner);
    inner.chat = async (messages, tools, signal, onDelta) => {
      seen.push({ tools: tools.length });
      return chat(messages, tools, signal, onDelta);
    };
    const manager = new DelegateManager({ settings: async () => baseSettings({ diagnoseStuck: true }), tabs: fakeTabs(), user: { ask: async () => 'once' as const }, client: () => inner as LLMClient, usage: async () => undefined });
    const res = await manager.start({ requester: { session: 's1', client: 'Claude Code' }, connection: 'p1', task: 'x', maxSteps: 1, vault: async () => ({ vault: undefined, vaultLocked: false }) });
    if (!res.ok) throw new Error(res.error);

    await vi.waitFor(() => expect(manager.diagnosisOf(res.record.run)).toBeDefined());

    expect(inner.calls).toBe(2);
    expect(seen.at(-1)?.tools).toBe(0);
    expect(manager.diagnosisOf(res.record.run)?.blockedBy).toMatchObject({ kind: 'missing-tool', needed: 'save-file', where: 1 });
    expect(manager.diagnosisOf(res.record.run)?.local.note).toBe(SECRET_NOTE);
    expect(manager.isDiagnosing(res.record.run)).toBe(false);
  });

  it('shows the run as diagnosing until the answer is in, and tells the panel when it is', async () => {
    let release: (r: ChatResult) => void = () => undefined;
    const changes: string[] = [];
    const client = scripted([call('get_page')]);
    const first = client.chat.bind(client);
    client.chat = async (m, t, s, d) => (client.calls === 0 ? first(m, t, s, d) : new Promise<ChatResult>((resolve) => ((client.calls += 1), (release = resolve))));
    const manager = new DelegateManager({
      settings: async () => baseSettings({ diagnoseStuck: true }),
      tabs: fakeTabs(),
      user: { ask: async () => 'once' as const },
      client: () => client,
      usage: async () => undefined,
      onChange: (r) => changes.push(`${r.state}:${manager.isDiagnosing(r.run)}`),
    });
    const res = await manager.start({ requester: { session: 's1', client: 'C' }, connection: 'p1', task: 'x', maxSteps: 1, vault: async () => ({ vault: undefined, vaultLocked: false }) });
    if (!res.ok) throw new Error(res.error);

    await vi.waitFor(() => expect(manager.isDiagnosing(res.record.run)).toBe(true));
    expect(manager.diagnosisOf(res.record.run)).toBeUndefined();
    release(diagReply());
    await vi.waitFor(() => expect(manager.isDiagnosing(res.record.run)).toBe(false));

    expect(manager.diagnosisOf(res.record.run)).toBeDefined();
    expect(changes.at(-1)).toBe('done:false');
  });

  it('adds the question’s cost to the run’s usage: written again with the diagnosis, once', async () => {
    const { start, finished, usage, manager } = setup([...stuck(), diagReply()]);
    const rec = await start({ maxSteps: 1 });

    const done = await finished(rec.run);
    await vi.waitFor(() => expect(usage.some((u) => u.diagnosis)).toBe(true));

    const withDiagnosis = usage.filter((u) => u.diagnosis);
    expect(withDiagnosis).toHaveLength(1);
    expect(withDiagnosis[0].record).toMatchObject({ run: done!.run, state: 'done' });
    expect(withDiagnosis[0].diagnosis).toBe(manager.diagnosisOf(rec.run));
    const written = usageRecordOf(done!, withDiagnosis[0].diagnosis);
    expect(written.llmCalls).toBe(done!.usage.modelCalls + 1);
    expect(written.promptTokens).toBe(done!.usage.promptTokens + 70);
    expect(written.outputTokens).toBe(done!.usage.outputTokens + 30);
  });

  it('keeps an unusable answer as kind unknown with the record’s evidence, and does not ask again', async () => {
    const { start, finished, client, manager } = setup([...stuck(), diagReply('I could not do it, sorry.')]);
    const rec = await start({ maxSteps: 1 });

    await finished(rec.run);
    await vi.waitFor(() => expect(manager.diagnosisOf(rec.run)).toBeDefined());

    expect(manager.diagnosisOf(rec.run)?.blockedBy.kind).toBe('unknown');
    expect(client.calls).toBe(2);
  });

  it('is not asked when the setting is off', async () => {
    const { start, finished, client, manager } = setup(stuck(), { settings: baseSettings({ diagnoseStuck: false }) });
    const rec = await start({ maxSteps: 1 });

    await finished(rec.run);
    await vi.waitFor(() => expect(manager.isDiagnosing(rec.run)).toBe(false));

    expect(client.calls).toBe(1);
    expect(manager.diagnosisOf(rec.run)).toBeUndefined();
  });

  it('is not asked after a run the user stopped', async () => {
    const { manager, start, finished, client } = setup(['hang']);
    const rec = await start();

    manager.stopByUser(rec.run);
    const done = await finished(rec.run);

    expect(done?.reason).toBe('aborted');
    expect(manager.isDiagnosing(rec.run)).toBe(false);
    expect(client.calls).toBeLessThanOrEqual(1);
  });

  it('is cut off after its time limit and then still gives a diagnosis of kind unknown', async () => {
    vi.useFakeTimers();
    const { start, manager, client } = setup([call('get_page'), 'hang']);
    const rec = await start({ maxSteps: 1 });
    await vi.waitFor(() => expect(manager.isDiagnosing(rec.run)).toBe(true));

    await vi.advanceTimersByTimeAsync(3 * MIN);

    await vi.waitFor(() => expect(manager.isDiagnosing(rec.run)).toBe(false));
    expect(client.calls).toBe(2);
    expect(manager.diagnosisOf(rec.run)?.blockedBy.kind).toBe('unknown');
  });
});

describe('what the model said about being stuck stays on the panel', () => {
  it('is in no MCP result of the run, at any detail, and in no part of the report or its link', async () => {
    const settings = baseSettings({ diagnoseStuck: true });
    const { manager, start, finished } = setup([call('get_page'), diagReply()], { settings });
    const rec = await start({ maxSteps: 1 });
    await finished(rec.run);
    await vi.waitFor(() => expect(manager.diagnosisOf(rec.run)).toBeDefined());
    const diagnosis = manager.diagnosisOf(rec.run)!;
    expect(diagnosis.local).toMatchObject({ note: SECRET_NOTE, neededText: SECRET_NEEDED });

    const replies: string[] = [];
    for (const detail of ['answer', 'summary', 'full']) {
      const r = await runDelegateCall(
        { name: 'get_delegate_result', args: { run: rec.run, wait_seconds: 0, detail } },
        { manager, settings, owner: 's1', client: 'Claude Code', vault: async () => ({ vault: undefined, vaultLocked: false }), secrets: () => [] },
      );
      replies.push(r.text);
    }
    const record = manager.records().find((r) => r.run === rec.run)!;
    const report = reportOfRun(record, diagnosis, '1.2.3');
    const link = buildIssueLink(report);

    for (const text of [...replies, report.title, report.body, link.url, decodeURIComponent(link.url), link.fullText, JSON.stringify(record)]) {
      expect(text).not.toContain(SECRET_NOTE);
      expect(text).not.toContain(SECRET_NEEDED);
    }
    expect(report.body).toContain('Blocked by: missing-tool');
  });
});
