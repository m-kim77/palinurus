import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatResult, LLMClient } from '../../src/lib/providers/types';
import { setLang } from '../../src/lib/i18n';
import type { Settings } from '../../src/lib/settings-store';
import { answer, baseSettings, call, fakeBrowser, fakeTabs, scripted, table, TABLE } from './delegate-fakes';
import type { VaultEntry } from '../../src/lib/vault/store';
import type { UserActionResult } from '../../src/lib/agent/tools';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, attach: async () => {}, sendCommand: async () => ({}) },
  tabs: { onCreated: { addListener: () => {} } },
});
vi.mock('../../src/lib/autoallow/store', () => ({
  autoAllow: { check: vi.fn(async () => ({ allow: false, reason: 'off' })) },
}));

const { DelegateManager, waitMs } = await import('../../src/lib/delegate/manager');
const { STOP_GRACE_MS } = await import('../../src/lib/delegate/limits');
const { FatalPageError } = await import('../../src/lib/browser/actions');
type Deps = import('../../src/lib/delegate/manager').DelegateDeps;
type StartRequest = import('../../src/lib/delegate/manager').StartRequest;
type DelegateUser = import('../../src/lib/delegate/waits').DelegateUser;

setLang('en');

const MIN = 60_000;
const SECRET = 'Sup3r-Secret-Value';

interface Setup {
  clients?: Record<string, LLMClient>;
  settings?: Settings;
  user?: Partial<DelegateUser>;
  vault?: VaultEntry[];
  limits?: Deps['limits'];
  tabs?: ReturnType<typeof fakeTabs>;
  onChange?: Deps['onChange'];
  onWait?: Deps['onWait'];
}

function setup(opts: Setup = {}) {
  const tabs = opts.tabs ?? fakeTabs();
  const user: DelegateUser = { ask: vi.fn(async () => 'once' as const), ...opts.user };
  const settings = opts.settings ?? baseSettings();
  const manager = new DelegateManager({
    settings: async () => settings,
    tabs,
    user,
    client: (p) => opts.clients?.[p.id] ?? scripted([answer('done')]),
    identity: async () => [],
    limits: opts.limits,
    onChange: opts.onChange,
    onWait: opts.onWait,
  });
  const request = (over: Partial<StartRequest> = {}): StartRequest => ({
    requester: { session: 's1', client: 'Claude Code' },
    connection: 'p1',
    task: 'Find the deadline',
    vault: async () => ({ vault: opts.vault, vaultLocked: false }),
    ...over,
  });
  return { manager, tabs, user, request };
}

/** Waits for the run to end (or wait for a person), letting fake time pass when it is on. */
async function settle(manager: InstanceType<typeof DelegateManager>, run: string, session = 's1') {
  return manager.wait(session, run, { timeoutMs: 300_000 });
}

/** Waits until the run has ended, past any wait for a person. */
async function finished(manager: InstanceType<typeof DelegateManager>, run: string, session = 's1') {
  await vi.waitFor(() => expect(manager.records().find((r) => r.run === run)?.state).toBe('done'));
  return settle(manager, run, session);
}

async function started(manager: InstanceType<typeof DelegateManager>, req: StartRequest) {
  const res = await manager.start(req);
  if (!res.ok) throw new Error(`start failed: ${res.error}`);
  return res.record;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('starting a run and getting its answer', () => {
  it('runs the task with the chosen connection and records the answer, requester and model', async () => {
    const { manager, request } = setup({ clients: { p1: scripted([table('Listing the dates'), answer('The deadline is 3 March.')]) } });

    const first = await started(manager, request());
    const done = await settle(manager, first.run);

    expect(first.state).toBe('running');
    expect(first.offeredTools).toContain('get_page');
    expect(done).toMatchObject({ state: 'done', reason: 'answer', outcome: 'unverified', answer: 'The deadline is 3 March.' });
    expect(done?.requester).toEqual({ session: 's1', client: 'Claude Code' });
    expect(done?.model).toMatchObject({ connection: 'p1', label: 'Local p1 · model-p1', model: 'model-p1' });
    expect(done?.steps).toMatchObject([{ n: 1, tool: 'present_table', ok: true }]);
    expect(done?.tables).toEqual([TABLE]);
    expect(done?.notes).toEqual(['Listing the dates']);
    expect(done?.endedAt).toBeTypeOf('number');
  });

  it('refuses a connection not chosen for delegated work', async () => {
    const { manager, tabs, request } = setup({ settings: baseSettings({ delegateModels: ['p2'] }) });

    const res = await manager.start(request({ connection: 'p1' }));

    expect(res).toMatchObject({ ok: false, error: 'unknown_model' });
    expect(tabs.lease).not.toHaveBeenCalled();
  });

  it('asks the approval card for a risky action, as the chat does, instead of running it unattended', async () => {
    const ask = vi.fn(async () => 'once' as const);
    const client = scripted([call('evaluate_js', { expression: 'document.title' }), answer('fine')]);
    const { manager, request } = setup({ user: { ask }, settings: baseSettings({ toolGroups: { dev: true } }), clients: { p1: client } });

    const rec = await started(manager, request());
    const done = await finished(manager, rec.run);

    expect(ask).toHaveBeenCalledWith(rec.run, expect.objectContaining({ kind: 'eval', what: 'document.title' }), expect.any(AbortSignal));
    expect(done?.steps[0]).toMatchObject({ tool: 'evaluate_js' });
    expect(done?.steps[0].result).not.toMatch(/unattended/);
  });
});

describe('capacity', () => {
  it('refuses a second run on the same connection without leasing tabs or keeping a record', async () => {
    const { manager, tabs, request } = setup({ clients: { p1: scripted(['hang']) } });
    const first = await started(manager, request());

    const res = await manager.start(request());

    expect(res).toMatchObject({ ok: false, error: 'capacity_busy' });
    expect(tabs.lease).toHaveBeenCalledTimes(1);
    expect(manager.records().map((r) => r.run)).toEqual([first.run]);
    manager.stop('s1', first.run);
  });

  it('refuses a run over the global limit without side effects', async () => {
    const { manager, tabs, request } = setup({ clients: { p1: scripted(['hang']), p2: scripted(['hang']) }, limits: { capacity: { total: 2, perConnection: 1 } } });
    const a = await started(manager, request({ connection: 'p1' }));
    const b = await started(manager, request({ connection: 'p2' }));

    const res = await manager.start(request({ connection: 'p3' }));

    expect(res).toMatchObject({ ok: false, error: 'capacity_busy' });
    expect(tabs.lease).toHaveBeenCalledTimes(2);
    expect(manager.records()).toHaveLength(2);
    manager.stop('s1', a.run);
    manager.stop('s1', b.run);
  });

  it('counts a place taken while a start is still leasing tabs', async () => {
    const tabs = fakeTabs();
    let lend: () => void = () => undefined;
    tabs.lease.mockImplementationOnce(() => new Promise((resolve) => (lend = () => resolve({ browser: fakeBrowser() }))));
    const { manager, request } = setup({ tabs, clients: { p1: scripted(['hang']) } });

    const pending = manager.start(request());
    await vi.waitFor(() => expect(tabs.lease).toHaveBeenCalledTimes(1));
    const second = await manager.start(request());
    lend();
    const first = await pending;

    expect(second).toMatchObject({ ok: false, error: 'capacity_busy' });
    expect(first.ok).toBe(true);
    if (first.ok) manager.stop('s1', first.record.run);
  });

  it('frees the place when a run ends', async () => {
    const { manager, request } = setup({ clients: { p1: scripted([answer('one')]) } });
    const first = await started(manager, request());
    await settle(manager, first.run);

    const res = await manager.start(request());

    expect(res.ok).toBe(true);
  });
});

describe('a start that fails', () => {
  it('gives back the tabs and the place', async () => {
    const tabs = fakeTabs();
    const { manager, request } = setup({ tabs });

    const res = await manager.start(request({ vault: async () => Promise.reject(new Error('vault unreadable')) }));
    const again = await manager.start(request());

    expect(res).toMatchObject({ ok: false, error: 'start_failed' });
    expect(tabs.release).toHaveBeenCalledWith('d1');
    expect(again.ok).toBe(true);
  });

  it('releases what was reserved when the lease itself fails', async () => {
    const tabs = fakeTabs();
    tabs.lease.mockRejectedValueOnce(new Error('no tab'));
    const { manager, request } = setup({ tabs });

    const res = await manager.start(request());

    const again = await manager.start(request());

    expect(res).toMatchObject({ ok: false, error: 'start_failed' });
    expect(tabs.release).toHaveBeenCalledTimes(1);
    expect(manager.records().map((r) => r.run)).toEqual(['d2']);
    expect(again.ok).toBe(true);
  });
});

describe('stop', () => {
  it('aborts the run, ends it as aborted and releases its tabs', async () => {
    const { manager, tabs, request } = setup({ clients: { p1: scripted(['hang']) } });
    const rec = await started(manager, request());

    const stopping = await manager.stop('s1', rec.run);
    const done = await settle(manager, rec.run);

    expect(stopping?.state).toBe('stopping');
    expect(done).toMatchObject({ state: 'done', reason: 'aborted' });
    expect(tabs.release).toHaveBeenCalledWith(rec.run);
  });

  it('gives the current state when stopped again', async () => {
    const { manager, request } = setup({ clients: { p1: scripted(['hang']) } });
    const rec = await started(manager, request());
    manager.stop('s1', rec.run);
    await settle(manager, rec.run);

    const again = await manager.stop('s1', rec.run);

    expect(again).toMatchObject({ state: 'done', reason: 'aborted' });
  });
});

describe('wait', () => {
  it('answers once the run ends', async () => {
    const { manager, request } = setup({ clients: { p1: scripted([table(), answer('found')]) } });
    const rec = await started(manager, request());

    const done = await manager.wait('s1', rec.run, { timeoutMs: 300_000 });

    expect(done).toMatchObject({ state: 'done', answer: 'found' });
  });

  it('answers as soon as the run waits for the user', async () => {
    let helped: (r: UserActionResult) => void = () => undefined;
    const help = vi.fn(() => new Promise<UserActionResult>((resolve) => (helped = resolve)));
    const { manager, request } = setup({ user: { help }, clients: { p1: scripted([call('request_user_action', { reason: 'login', message: 'Please log in' }), answer('logged in')]) } });
    const rec = await started(manager, request());

    const waiting = await manager.wait('s1', rec.run, { timeoutMs: 300_000 });
    helped({ resumed: true });
    const done = await finished(manager, rec.run);

    expect(waiting).toMatchObject({ state: 'waiting_user', wait: { kind: 'user', reason: 'login', message: 'Please log in' } });
    expect(done).toMatchObject({ state: 'done', reason: 'answer', answer: 'logged in' });
  });

  it('answers with the record so far when the time is up', async () => {
    vi.useFakeTimers();
    const { manager, request } = setup({ clients: { p1: scripted(['hang']) } });
    const rec = await started(manager, request());

    const pending = manager.wait('s1', rec.run, { timeoutMs: 5_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    const res = await pending;

    expect(res?.state).toBe('running');
    manager.stop('s1', rec.run);
  });

  it('caps a wait at 300 seconds', async () => {
    vi.useFakeTimers();
    const { manager, request } = setup({ clients: { p1: scripted(['hang']) } });
    const rec = await started(manager, request());
    let answered = false;

    void manager.wait('s1', rec.run, { timeoutMs: 3_600_000 }).then(() => (answered = true));
    await vi.advanceTimersByTimeAsync(300_000);

    expect(answered).toBe(true);
    manager.stop('s1', rec.run);
  });

  it('ends only the wait when it is cancelled: the run goes on', async () => {
    const { manager, request } = setup({ clients: { p1: scripted(['hang']) } });
    const rec = await started(manager, request());
    const ctrl = new AbortController();

    const pending = manager.wait('s1', rec.run, { timeoutMs: 300_000, signal: ctrl.signal });
    ctrl.abort();
    const res = await pending;

    expect(res?.state).toBe('running');
    expect(manager.get('s1', rec.run)?.state).toBe('running');
    manager.stop('s1', rec.run);
  });
});

describe('lifetime', () => {
  it('ends a run that goes past its time as a timeout of the execution', async () => {
    vi.useFakeTimers();
    const { manager, tabs, request } = setup({ clients: { p1: scripted(['hang']) } });
    const rec = await started(manager, request());

    await vi.advanceTimersByTimeAsync(30 * MIN);
    const done = await settle(manager, rec.run);

    expect(done).toMatchObject({ state: 'done', reason: 'timeout', timeoutScope: 'execution' });
    expect(tabs.release).toHaveBeenCalledWith(rec.run);
  });

  it('ends a run whose approval card is not answered in 10 minutes, and ignores a late answer', async () => {
    vi.useFakeTimers();
    let late: (c: 'once') => void = () => undefined;
    const ask = vi.fn(() => new Promise<'once'>((resolve) => (late = resolve)));
    const client = scripted([call('evaluate_js', { expression: 'document.title' }), answer('never')]);
    const { manager, request } = setup({ user: { ask }, settings: baseSettings({ toolGroups: { dev: true } }), clients: { p1: client } });
    const rec = await started(manager, request());

    const waiting = await manager.wait('s1', rec.run, { timeoutMs: 300_000 });
    await vi.advanceTimersByTimeAsync(10 * MIN);
    late('once');
    const done = await settle(manager, rec.run);

    expect(waiting?.state).toBe('waiting_approval');
    expect(done).toMatchObject({ state: 'done', reason: 'timeout', timeoutScope: 'approval' });
    expect(client.calls).toBe(1);
  });

  it('stops the run clock while waiting for approval', async () => {
    vi.useFakeTimers();
    let answerCard: (c: 'once') => void = () => undefined;
    const ask = vi.fn(() => new Promise<'once'>((resolve) => (answerCard = resolve)));
    const { manager, request } = setup({ user: { ask }, settings: baseSettings({ toolGroups: { dev: true } }), clients: { p1: scripted([call('evaluate_js', { expression: '1' }), 'hang']) }, limits: { runMs: 5 * MIN } });
    const rec = await started(manager, request());
    await manager.wait('s1', rec.run, { timeoutMs: 300_000 });

    await vi.advanceTimersByTimeAsync(9 * MIN);
    answerCard('once');
    await vi.advanceTimersByTimeAsync(1 * MIN);
    const mid = manager.get('s1', rec.run);
    await vi.advanceTimersByTimeAsync(5 * MIN);
    const done = await settle(manager, rec.run);

    expect(mid?.state).toBe('running');
    expect(done).toMatchObject({ reason: 'timeout', timeoutScope: 'execution' });
  });

  it('ends a run as needs-user when nobody can be asked for help', async () => {
    const { manager, request } = setup({ clients: { p1: scripted([call('request_user_action', { reason: 'captcha', message: 'Solve it' })]) } });
    const rec = await started(manager, request());

    const done = await settle(manager, rec.run);

    expect(done).toMatchObject({ state: 'done', reason: 'needs-user' });
  });

  it('ends a run whose help request is not answered in 10 minutes', async () => {
    vi.useFakeTimers();
    const help = vi.fn(() => new Promise<UserActionResult>(() => undefined));
    const { manager, request } = setup({ user: { help }, clients: { p1: scripted([call('request_user_action', { reason: 'login', message: 'Log in' })]) } });
    const rec = await started(manager, request());
    await manager.wait('s1', rec.run, { timeoutMs: 300_000 });

    await vi.advanceTimersByTimeAsync(10 * MIN);
    const done = await settle(manager, rec.run);

    expect(done).toMatchObject({ reason: 'timeout', timeoutScope: 'user' });
  });

  it('does not run the rest of a reply after the user helped, and the next model call sees the page as it is now', async () => {
    let page = 'OLD-PAGE';
    let snapshots = 0;
    const help = vi.fn(async () => {
      page = 'NEW-PAGE-AFTER-LOGIN';
      return { resumed: true };
    });
    const reply: ChatResult = {
      content: '',
      toolCalls: [
        { id: 'a', name: 'request_user_action', arguments: { reason: 'login', message: 'Log in' } },
        { id: 'b', name: 'present_table', arguments: TABLE },
      ],
    };
    const client = scripted([reply, answer('ok')]);
    const tabs = fakeTabs({
      snapshot: () => {
        snapshots++;
        return `<page_snapshot>\n${page}\n</page_snapshot>`;
      },
    });
    const { manager, request } = setup({ tabs, user: { help }, clients: { p1: client } });
    const rec = await started(manager, request());

    const done = await finished(manager, rec.run);

    const second = JSON.stringify(client.seen[1]);
    expect(done?.steps.map((s) => s.tool)).toEqual(['request_user_action']);
    expect(done?.reason).toBe('answer');
    expect(snapshots).toBeGreaterThan(0);
    expect(second).toContain('NEW-PAGE-AFTER-LOGIN');
    expect(JSON.stringify(client.seen[0])).not.toContain('NEW-PAGE-AFTER-LOGIN');
    expect(second).toContain('Not run: the user paused');
  });
});

describe('bridge drop', () => {
  it('keeps the run going when the session comes back within 2 minutes', async () => {
    vi.useFakeTimers();
    const { manager, request } = setup({ clients: { p1: scripted(['hang']) } });
    const rec = await started(manager, request());

    manager.bridgeDropped('s1');
    await vi.advanceTimersByTimeAsync(MIN);
    manager.bridgeReturned('s1');
    await vi.advanceTimersByTimeAsync(5 * MIN);

    expect(manager.get('s1', rec.run)?.state).toBe('running');
    manager.stop('s1', rec.run);
  });

  it('stops the session’s runs and drops their records after 2 minutes away', async () => {
    vi.useFakeTimers();
    const { manager, tabs, request } = setup({ clients: { p1: scripted(['hang']) } });
    const rec = await started(manager, request());

    manager.bridgeDropped('s1');
    await vi.advanceTimersByTimeAsync(2 * MIN);

    expect(tabs.release).toHaveBeenCalledWith(rec.run);
    expect(manager.get('s1', rec.run)).toBeUndefined();
    expect(manager.records()).toEqual([]);
  });
});

describe('ownership', () => {
  it('answers another session like an unknown run, for reading, waiting and stopping', async () => {
    const { manager, request } = setup({ clients: { p1: scripted(['hang']) } });
    const rec = await started(manager, request());

    const read = manager.get('stranger', rec.run);
    const waited = await manager.wait('stranger', rec.run, { timeoutMs: 1000 });
    const stopped = await manager.stop('stranger', rec.run);

    expect(read).toBeUndefined();
    expect(waited).toBeUndefined();
    expect(stopped).toBeUndefined();
    expect(manager.get('stranger', rec.run)).toEqual(manager.get('stranger', 'd999'));
    expect(manager.get('s1', rec.run)?.state).toBe('running');
    manager.stop('s1', rec.run);
  });

  it('lets the panel user stop any run', async () => {
    const { manager, request } = setup({ clients: { p1: scripted(['hang']) } });
    const rec = await started(manager, request());

    manager.stopByUser(rec.run);
    const done = await settle(manager, rec.run);

    expect(done?.reason).toBe('aborted');
  });
});

describe('re-delegation', () => {
  it('is not offered, and is refused when the model calls it anyway', async () => {
    const { manager, request } = setup({ clients: { p1: scripted([call('delegate_task', { model: 'x', task: 'do it' }), answer('I did it myself')]) } });
    const rec = await started(manager, request());

    const done = await settle(manager, rec.run);

    expect(rec.offeredTools).not.toContain('delegate_task');
    expect(done?.steps[0]).toMatchObject({ tool: 'delegate_task', ok: false });
    expect(done?.steps[0].result).toMatch(/cannot delegate again/);
  });
});

describe('masking', () => {
  const LOGIN_ID = 'alice-login-id';
  const SNIPPET = 'plain-snippet-text';
  const vault: VaultEntry[] = [
    { key: 'site_id', label: 'Site ID', value: LOGIN_ID, kind: 'snippet', origins: ['https://example.com'] },
    { key: 'site_pw', label: 'Site password', value: SECRET, kind: 'secret', origins: ['https://example.com'] },
    { key: 'note', label: 'Note', value: SNIPPET, kind: 'snippet', origins: ['https://example.com'] },
  ];

  it('never keeps a vault secret or a saved login ID in the record', async () => {
    const client = scripted([call('type', { ref: 3, text: SECRET }, `I will type ${SECRET} for ${LOGIN_ID}`), answer(`The password was ${SECRET} and the ID ${LOGIN_ID}.`)]);
    const { manager, request } = setup({ vault, clients: { p1: client } });
    const rec = await started(manager, request({ task: `Log in as ${LOGIN_ID} with ${SECRET}` }));

    const done = await settle(manager, rec.run);

    expect(done?.state).toBe('done');
    expect(JSON.stringify(done)).not.toContain(SECRET);
    expect(JSON.stringify(done)).not.toContain(LOGIN_ID);
    expect(done?.steps[0].args.text).toBe('(hidden)');
  });

  it('leaves a saved snippet that is not a login ID, as the chat does', async () => {
    const { manager, request } = setup({ vault, clients: { p1: scripted([answer(`The note says ${SNIPPET}.`)]) } });
    const rec = await started(manager, request());

    const done = await settle(manager, rec.run);

    expect(done?.answer).toContain(SNIPPET);
  });

  it('never shows a typed value in a step label, last, or notes, also when the action stops the run', async () => {
    const TYPED = 'hunter2-typed-by-the-model';
    const tabs = fakeTabs({
      methods: {
        type: () => {
          throw new FatalPageError('The target tab was closed.');
        },
      },
    });
    const client = scripted([call('type', { ref: 3, text: TYPED, submit: true }, `Typing ${TYPED} now`)]);
    const { manager, request } = setup({ tabs, clients: { p1: client } });
    const rec = await started(manager, request());

    const done = await finished(manager, rec.run);

    expect(done?.reason).toBe('error');
    expect(done?.steps[0].tool).toBe('type');
    expect(JSON.stringify(done)).not.toContain(TYPED);
    expect(done?.steps[0].label).toContain('••••');
    expect(done?.last).not.toContain(TYPED);
    expect(done?.notes[0]).not.toContain(TYPED);
  });
});

describe('scope', () => {
  it('refuses folders beyond what the parent has', async () => {
    const folder = { id: 'f1', name: 'docs', kind: 'memory' as const, permission: 'granted' as const, addedAt: 0 };
    const { manager, tabs, request } = setup();

    const res = await manager.start(request({ scope: { folders: [{ id: 'f1', access: 'write' }], parent: async () => [{ folder, access: 'read' }] } }));

    expect(res).toMatchObject({ ok: false, error: 'scope_denied' });
    expect(tabs.lease).not.toHaveBeenCalled();
  });
});

describe('retention', () => {
  it('keeps the latest read records per session and every unread one', async () => {
    const replies = Array.from({ length: 6 }, (_, i) => answer(`answer ${i}`));
    const { manager, request } = setup({ clients: { p1: scripted(replies) }, limits: { retention: { viewed: 2, viewedBytes: 1e9, unviewed: 10 } } });
    const runs: string[] = [];
    for (let i = 0; i < 6; i++) {
      const rec = await started(manager, request());
      await vi.waitFor(() => expect(manager.records().find((r) => r.run === rec.run)?.state).toBe('done'));
      await settle(manager, rec.run);
      runs.push(rec.run);
    }
    const unread = await started(manager, request({ connection: 'p2' }));
    await vi.waitFor(() => expect(manager.records().find((r) => r.run === unread.run)?.state).toBe('done'));

    const kept = manager.records().map((r) => r.run);

    expect(kept).toEqual([runs[4], runs[5], unread.run]);
  });

  it('refuses new delegations while too many results are unread', async () => {
    const { manager, request } = setup({ clients: { p1: scripted([answer('a')]) }, limits: { retention: { viewed: 20, viewedBytes: 1e9, unviewed: 1 } } });
    const rec = await started(manager, request());
    await vi.waitFor(() => expect(manager.records()[0]?.state).toBe('done'));
    await new Promise((r) => setTimeout(r, 0));

    const res = await manager.start(request());
    manager.get('s1', rec.run);
    const after = await manager.start(request());

    expect(res).toMatchObject({ ok: false, error: 'unread_full' });
    expect(after.ok).toBe(true);
  });
});


describe('a run that does not stop', () => {
  it('is finalized with its current record after the stop grace, freeing its tabs and place', async () => {
    vi.useFakeTimers();
    const client = scripted(['stuck']);
    const { manager, tabs, request } = setup({ clients: { p1: client, p2: scripted([answer('next')]) } });
    const rec = await started(manager, request());
    await vi.advanceTimersByTimeAsync(0);

    manager.stop('s1', rec.run);
    await vi.advanceTimersByTimeAsync(STOP_GRACE_MS - 1);
    const before = manager.get('s1', rec.run);
    await vi.advanceTimersByTimeAsync(1);
    const done = manager.get('s1', rec.run);

    expect(before?.state).toBe('stopping');
    expect(done).toMatchObject({ state: 'done', reason: 'aborted', forcedEnd: true, outcome: 'failed' });
    expect(tabs.release).toHaveBeenCalledTimes(1);
    expect((await manager.start(request({ connection: 'p1' }))).ok).toBe(true);
  });

  it('cuts off a run that hangs past its time limit and keeps the timeout scope', async () => {
    vi.useFakeTimers();
    const { manager, request } = setup({ clients: { p1: scripted(['stuck']) } });
    const rec = await started(manager, request());

    await vi.advanceTimersByTimeAsync(30 * MIN + STOP_GRACE_MS);
    const done = manager.get('s1', rec.run);

    expect(done).toMatchObject({ state: 'done', reason: 'timeout', timeoutScope: 'execution', forcedEnd: true });
  });

  it('cuts off a run whose session did not come back', async () => {
    vi.useFakeTimers();
    const { manager, tabs, request } = setup({ clients: { p1: scripted(['stuck']) } });
    const rec = await started(manager, request());

    manager.bridgeDropped('s1');
    await vi.advanceTimersByTimeAsync(2 * MIN + STOP_GRACE_MS);

    expect(tabs.release).toHaveBeenCalledWith(rec.run);
    expect(manager.records()).toEqual([]);
  });

  it('ignores the late result of the hung run: no second finalize or release', async () => {
    vi.useFakeTimers();
    const onChange = vi.fn();
    const client = scripted(['stuck']);
    const { manager, tabs, request } = setup({ clients: { p1: client }, onChange });
    const rec = await started(manager, request());
    await vi.advanceTimersByTimeAsync(0);
    manager.stopByUser(rec.run);
    await vi.advanceTimersByTimeAsync(STOP_GRACE_MS);
    const doneCalls = () => onChange.mock.calls.filter(([r]) => r.state === 'done').length;
    const before = manager.get('s1', rec.run);

    client.unstick(answer('too late'));
    await vi.advanceTimersByTimeAsync(1000);

    expect(manager.get('s1', rec.run)).toEqual(before);
    expect(before?.answer).toBeUndefined();
    expect(tabs.release).toHaveBeenCalledTimes(1);
    expect(doneCalls()).toBe(1);
  });
});

describe('listeners and failures inside a run', () => {
  it('is not broken by onChange and onWait that throw', async () => {
    const onChange = vi.fn(() => {
      throw new Error('panel gone');
    });
    const onWait = vi.fn(() => {
      throw new Error('panel gone');
    });
    const ask = vi.fn(async () => 'once' as const);
    const client = scripted([call('evaluate_js', { expression: '1' }), answer('fine')]);
    const { manager, tabs, request } = setup({ onChange, onWait, user: { ask }, settings: baseSettings({ toolGroups: { dev: true } }), clients: { p1: client } });

    const rec = await started(manager, request());
    const done = await finished(manager, rec.run);

    expect(onChange).toHaveBeenCalled();
    expect(onWait).toHaveBeenCalled();
    expect(done).toMatchObject({ state: 'done', reason: 'answer', answer: 'fine' });
    expect(tabs.release).toHaveBeenCalledTimes(1);
  });

  it('finalizes a run whose first browser call throws, and releases its tabs', async () => {
    const tabs = fakeTabs();
    tabs.lease.mockImplementationOnce(async () => ({
      browser: {
        tabId: 1,
        tab: () => {
          throw new Error('tab exploded');
        },
      } as never,
    }));
    const { manager, request } = setup({ tabs, clients: { p1: scripted([answer('unused')]) } });

    const rec = await started(manager, request());
    const done = await finished(manager, rec.run);

    expect(done).toMatchObject({ state: 'done', reason: 'error' });
    expect(tabs.release).toHaveBeenCalledTimes(1);
  });
});

describe('a finished run is shown only once its tabs are back', () => {
  it('never shows done through get, records or onChange while the lease is held', async () => {
    const tabs = fakeTabs();
    let back: () => void = () => undefined;
    tabs.release.mockImplementation(() => new Promise<undefined>((resolve) => (back = () => resolve(undefined))));
    const states: string[] = [];
    const { manager, request } = setup({ tabs, clients: { p1: scripted([answer('quick')]) }, onChange: (r) => states.push(r.state) });
    const rec = await started(manager, request());

    await vi.waitFor(() => expect(tabs.release).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    const during = { get: manager.get('s1', rec.run)?.state, records: manager.records().map((r) => r.state), told: [...states] };
    const waiting = manager.wait('s1', rec.run, { timeoutMs: 300_000 });
    back();
    const done = await waiting;

    expect(during.get).not.toBe('done');
    expect(during.records).not.toContain('done');
    expect(during.told).not.toContain('done');
    expect(done).toMatchObject({ state: 'done', answer: 'quick' });
    expect(states.at(-1)).toBe('done');
  });
});

describe('a session that ends while its run is starting', () => {
  it('leaves no run behind: the lease is released and the start fails', async () => {
    const tabs = fakeTabs();
    let lend: () => void = () => undefined;
    tabs.lease.mockImplementationOnce(() => new Promise((resolve) => (lend = () => resolve({ browser: fakeBrowser() }))));
    const client = scripted([answer('never asked')]);
    const { manager, request } = setup({ tabs, clients: { p1: client } });

    const pending = manager.start(request());
    await vi.waitFor(() => expect(tabs.lease).toHaveBeenCalledTimes(1));
    manager.endSession('s1');
    lend();
    const res = await pending;

    expect(res).toMatchObject({ ok: false, error: 'session_ended' });
    expect(tabs.release).toHaveBeenCalledTimes(1);
    expect(manager.records()).toEqual([]);
    expect(client.calls).toBe(0);
    expect((await manager.start(request())).ok).toBe(true);
  });
});

describe('the message of a failed start', () => {
  it.each([
    ['an Error with a host and a key', new Error('connect ECONNREFUSED http://10.0.0.5:1234 key=sk-abc123')],
    ['a thrown string', 'http://secret.internal:8080/v1'],
    ['a thrown object', { url: 'http://secret.internal:8080', apiKey: 'sk-abc123' }],
  ])('has a fixed text and no raw cause when the lease throws %s', async (_name, thrown) => {
    const tabs = fakeTabs();
    tabs.lease.mockRejectedValueOnce(thrown);
    const { manager, request } = setup({ tabs });

    const res = await manager.start(request());

    expect(res).toEqual({ ok: false, error: 'start_failed', message: 'The run could not be started: no tab could be lent to it.' });
  });

  it('says the model connection could not be reached when looking up the served model fails', async () => {
    const manager = new DelegateManager({
      settings: async () => baseSettings(),
      tabs: fakeTabs(),
      user: { ask: async () => 'once' },
      client: () => scripted([]),
      served: async () => {
        throw new Error('http://192.168.1.9:1234 refused');
      },
    });

    const res = await manager.start({ requester: { session: 's1', client: 'Codex' }, connection: 'p1', task: 't', vault: async () => ({ vault: undefined, vaultLocked: false }) });

    expect(res).toMatchObject({ ok: false, error: 'start_failed', message: 'The run could not be started: the model connection could not be reached.' });
  });
});

describe('wait with an unusable timeout', () => {
  it.each([[Number.NaN], [Number.POSITIVE_INFINITY], [Number.NEGATIVE_INFINITY]])('uses the 60 s default for %s', async (timeoutMs) => {
    vi.useFakeTimers();
    const { manager, request } = setup({ clients: { p1: scripted(['hang']) } });
    const rec = await started(manager, request());
    let answered = false;

    void manager.wait('s1', rec.run, { timeoutMs }).then(() => (answered = true));
    await vi.advanceTimersByTimeAsync(59_999);
    const early = answered;
    await vi.advanceTimersByTimeAsync(1);

    expect(early).toBe(false);
    expect(answered).toBe(true);
    manager.stop('s1', rec.run);
  });

  it('clamps a negative timeout to an immediate answer', () => {
    expect(waitMs(-5)).toBe(0);
    expect(waitMs(undefined)).toBe(60_000);
    expect(waitMs(1e9)).toBe(300_000);
  });
});
