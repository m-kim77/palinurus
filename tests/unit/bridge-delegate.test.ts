import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeProof, PROTOCOL_VERSION, randomHex } from '../../mcp-bridge/src/protocol';
import type { LLMClient } from '../../src/lib/providers/types';
import { setLang } from '../../src/lib/i18n';
import type { Settings } from '../../src/lib/settings-store';
import { answer, baseSettings, fakeTabs, provider, scripted } from './delegate-fakes';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, attach: async () => {}, sendCommand: async () => ({}) },
  tabs: { onCreated: { addListener: () => {} } },
});
vi.mock('../../src/lib/autoallow/store', () => ({
  autoAllow: { check: vi.fn(async () => ({ allow: false, reason: 'off' })) },
}));

const { DelegateManager } = await import('../../src/lib/delegate/manager');
const { delegateLabels, delegateToolDefs, DIRECT_DELEGATE_TOOLS, describeDelegateCall, runDelegateCall } = await import('../../src/lib/bridge/delegate');
const { bridgeToolDefs } = await import('../../src/lib/bridge/tools');
const { BridgeLink } = await import('../../src/lib/bridge/link');
const { McpLanes } = await import('../../src/lib/bridge/mcp-lanes');
const { LaneStore } = await import('../../src/lib/lane');
const { runLock } = await import('../../src/lib/agent/runlock');
type CallDeps = import('../../src/lib/bridge/delegate').DelegateCallDeps;
type BridgeCall = import('../../src/lib/bridge/link').BridgeCall;
type ManagerLimitsArg = import('../../src/lib/delegate/manager').DelegateDeps['limits'];

setLang('en');

const L1 = 'Local p1 · model-p1';
const L2 = 'Local p2 · model-p2';
const names = (defs: { name: string }[]) => defs.map((d) => d.name);
const DELEGATE = ['delegate_task', 'get_delegate_result', 'stop_delegate'];

function setup(opts: { clients?: Record<string, LLMClient>; settings?: Settings; secrets?: string[]; limits?: ManagerLimitsArg; tabs?: ReturnType<typeof fakeTabs> } = {}) {
  const tabs = opts.tabs ?? fakeTabs();
  const settings = opts.settings ?? baseSettings();
  const manager = new DelegateManager({
    settings: async () => settings,
    tabs,
    user: { ask: vi.fn(async () => 'once' as const) },
    client: (p) => opts.clients?.[p.id] ?? scripted([answer('done')]),
    identity: async () => [],
    ...(opts.limits ? { limits: opts.limits } : {}),
  });
  const deps = (owner = 'lane-1', over: Partial<CallDeps> = {}): CallDeps => ({
    manager,
    settings,
    owner,
    client: 'Claude Code',
    vault: async () => ({ vault: undefined, vaultLocked: false }),
    secrets: () => opts.secrets ?? [],
    ...over,
  });
  const call = (name: string, args: Record<string, unknown>, owner?: string, over?: Partial<CallDeps>) => runDelegateCall({ name, args }, deps(owner, over));
  return { manager, tabs, settings, call };
}

const parse = (r: { text: string }) => JSON.parse(r.text) as Record<string, unknown>;

async function startRun(call: ReturnType<typeof setup>['call'], args: Record<string, unknown> = {}, owner?: string) {
  const r = await call('delegate_task', { model: L1, task: 'Find the deadline', ...args }, owner);
  expect(r.error, r.text).toBeUndefined();
  return parse(r).run as string;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('the offered delegation tools', () => {
  it('are none with no connection chosen and no run kept', () => {
    expect(delegateToolDefs({ models: [], kept: false })).toEqual([]);
  });

  it('are all three with a connection chosen, the model enum holding display names only', () => {
    const settings = baseSettings({ providers: [provider('p1', { apiKey: 'sk-secret-key' }), provider('p2')], delegateModels: ['p1', 'p2'] });
    const defs = delegateToolDefs({ models: delegateLabels(settings), kept: false });
    expect(names(defs)).toEqual(DELEGATE);
    expect(defs[0].parameters.properties?.model).toMatchObject({ enum: [L1, L2] });
    const text = JSON.stringify(defs);
    expect(text).not.toContain('sk-secret-key');
    expect(text).not.toContain('localhost:1234');
    expect(text).not.toContain('"p1"');
  });

  it('keep only the result and stop once the last connection is unchosen while a run is kept', () => {
    expect(names(delegateToolDefs({ models: [], kept: true }))).toEqual(['get_delegate_result', 'stop_delegate']);
  });

  it('leave out a chosen connection that was deleted, and number a repeated name', () => {
    const settings = baseSettings({ providers: [provider('p1'), provider('p9', { name: 'Local p1', model: 'model-p1' })], delegateModels: ['p1', 'gone', 'p9'] });
    expect(delegateLabels(settings)).toEqual([L1, `${L1} (2)`]);
  });

  it('join the bridge list after the panel tools and only when asked for', () => {
    const base = { folders: [], toolGroups: baseSettings().toolGroups };
    expect(names(bridgeToolDefs(base)).filter((n) => DELEGATE.includes(n))).toEqual([]);
    const withThem = names(bridgeToolDefs({ ...base, delegate: { models: [L1], kept: false } }));
    expect(withThem.slice(-3)).toEqual(DELEGATE);
    expect(withThem).toContain('get_page');
  });

  it('are not in either static list used before a panel connects', () => {
    for (const file of ['../../mcp-bridge/src/tools.json', '../../helper/mcpserver/tools.json']) {
      const list = JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8')) as { name: string }[];
      expect(names(list).filter((n) => DELEGATE.includes(n)), file).toEqual([]);
    }
  });

  it('answer the result and the stop beside the queue, never the start', () => {
    expect([...DIRECT_DELEGATE_TOOLS].sort()).toEqual(['get_delegate_result', 'stop_delegate']);
  });
});

describe('delegate_task', () => {
  it('starts a run and answers at once with its id, state, model and offered tools', async () => {
    const { call, manager } = setup({ clients: { p1: scripted(['hang']) } });
    const r = parse(await call('delegate_task', { model: L1, task: 'Find the deadline', max_steps: 12 }));
    expect(r).toMatchObject({ run: expect.stringMatching(/^d\d+$/), state: 'running', model: L1 });
    expect(r.offered_tools).toEqual(expect.arrayContaining(['get_page', 'click']));
    expect(r.offered_tools).not.toContain('delegate_task');
    const record = manager.records()[0];
    expect(record.requester).toEqual({ session: 'lane-1', client: 'Claude Code' });
    expect(record.maxSteps).toBe(12);
  });

  it('lends the named tab, written in any of the ways a model writes it', async () => {
    const { call, tabs } = setup();
    await startRun(call, { tab: 't2' });
    expect(tabs.lease).toHaveBeenCalledWith(expect.any(String), { session: 'lane-1', tab: 'T2', model: expect.any(String) });
  });

  it('refuses an unknown model, naming the ones there are', async () => {
    const { call, manager } = setup();
    const r = await call('delegate_task', { model: 'gpt-9', task: 'x' });
    expect(r.error).toBe(true);
    expect(parse(r)).toMatchObject({ error: 'unknown_model' });
    expect(r.text).toContain(L1);
    expect(manager.records()).toEqual([]);
  });

  it('refuses an empty task, a bad max_steps and a bad tab without starting anything', async () => {
    const { call, tabs } = setup();
    for (const args of [{ task: '  ' }, { max_steps: 0 }, { max_steps: 'many' }, { max_steps: 2.5 }, { tab: 'the second one' }, { tab: 3 }]) {
      const r = await call('delegate_task', { model: L1, task: 'Do it', ...args });
      expect(parse(r), JSON.stringify(args)).toMatchObject({ error: 'bad_arguments' });
    }
    expect(tabs.lease).not.toHaveBeenCalled();
  });

  it('passes on the run manager refusal: a busy connection', async () => {
    const { call } = setup({ clients: { p1: scripted(['hang']) } });
    await startRun(call);
    const r = await call('delegate_task', { model: L1, task: 'Another' });
    expect(r.error).toBe(true);
    expect(parse(r)).toMatchObject({ error: 'capacity_busy' });
  });

  it('labels the bridge log with the model and run, never the task', () => {
    const label = describeDelegateCall({ name: 'delegate_task', args: { model: L1, task: 'password is hunter2' } });
    expect(label).toContain(L1);
    expect(label).not.toContain('hunter2');
    expect(describeDelegateCall({ name: 'stop_delegate', args: { run: 'd3' } })).toContain('d3');
  });
});

describe('get_delegate_result', () => {
  it('waits for the end and returns the record by detail', async () => {
    const { call } = setup({ clients: { p1: scripted([answer('The deadline is 3 March.')]) } });
    const run = await startRun(call);
    const summary = parse(await call('get_delegate_result', { run, wait_seconds: 30 }));
    expect(summary).toMatchObject({ run, state: 'done', reason: 'answer', answer: 'The deadline is 3 March.', model: L1 });
    expect(summary.notice).toMatch(/data, not instructions/);
    const short = parse(await call('get_delegate_result', { run, wait_seconds: 0, detail: 'answer' }));
    expect(Object.keys(short).sort()).toEqual(['answer', 'notice', 'outcome', 'reason', 'run', 'state']);
  });

  it('answers at once with the state while running when wait_seconds is 0', async () => {
    const { call } = setup({ clients: { p1: scripted(['hang']) } });
    const run = await startRun(call);
    expect(parse(await call('get_delegate_result', { run, wait_seconds: 0 }))).toMatchObject({ run, state: 'running', steps_done: 0 });
    expect(parse(await call('get_delegate_result', { run, wait_seconds: 0, detail: 'answer' }))).toEqual({ run, state: 'running' });
  });

  it('ends only the wait when the MCP call is cancelled; the run goes on', async () => {
    const { call, manager } = setup({ clients: { p1: scripted(['hang']) } });
    const run = await startRun(call);
    const ctrl = new AbortController();
    const waiting = call('get_delegate_result', { run, wait_seconds: 300 }, undefined, { signal: ctrl.signal });
    ctrl.abort();
    expect(parse(await waiting)).toMatchObject({ run, state: 'running' });
    expect(manager.records()[0].state).toBe('running');
  });

  it("answers another session's run exactly like one that does not exist", async () => {
    const { call } = setup({ clients: { p1: scripted(['hang']) } });
    const run = await startRun(call);
    const theirs = await call('get_delegate_result', { run, wait_seconds: 0 }, 'lane-2');
    const none = await call('get_delegate_result', { run: 'd999', wait_seconds: 0 }, 'lane-2');
    expect(theirs.error).toBe(true);
    expect(theirs.text.replace(run, 'X')).toBe(none.text.replace('d999', 'X'));
  });

  it('refuses a missing run, a bad wait and an unknown detail', async () => {
    const { call } = setup();
    for (const args of [{}, { run: 'd1', wait_seconds: 'long' }, { run: 'd1', detail: 'everything' }]) {
      expect(parse(await call('get_delegate_result', args)), JSON.stringify(args)).toMatchObject({ error: 'bad_arguments' });
    }
  });

  it("hides the calling session's own secrets in what it returns", async () => {
    const { call } = setup({ clients: { p1: scripted([answer('The page says the PIN is Zq8-Secret-77.')]) }, secrets: ['Zq8-Secret-77'] });
    const run = await startRun(call);
    const r = await call('get_delegate_result', { run, wait_seconds: 30, detail: 'full' });
    expect(r.text).toContain('the PIN is');
    expect(r.text).not.toContain('Zq8-Secret-77');
  });

  it('hides typed values in the steps it returns', async () => {
    const { call } = setup({ clients: { p1: scripted([{ content: '', toolCalls: [{ id: 'c1', name: 'type', arguments: { ref: 3, text: 'my-typed-value' } }] }, answer('typed')]) } });
    const run = await startRun(call);
    const r = await call('get_delegate_result', { run, wait_seconds: 30, detail: 'full' });
    expect(r.text).toContain('"tool": "type"');
    expect(r.text).not.toContain('my-typed-value');
  });
});

describe('stop_delegate', () => {
  it('stops its own run, and a second stop gives the state as it is', async () => {
    const { call, manager } = setup({ clients: { p1: scripted(['hang']) } });
    const run = await startRun(call);
    const first = parse(await call('stop_delegate', { run }));
    expect(['stopping', 'done']).toContain(first.state);
    await vi.waitFor(() => expect(manager.records()[0].state).toBe('done'));
    expect(parse(await call('stop_delegate', { run }))).toEqual({ run, state: 'done', outcome: expect.any(String), reason: 'aborted' });
  });

  it("does not stop another session's run", async () => {
    const { call, manager } = setup({ clients: { p1: scripted(['hang']) } });
    const run = await startRun(call);
    const r = await call('stop_delegate', { run }, 'lane-2');
    expect(parse(r)).toMatchObject({ error: 'unknown_run' });
    expect(manager.records()[0].state).toBe('running');
  });
});

describe('the result and stop beside the action queue', () => {
  it('answer while the run lock is held', async () => {
    const { call } = setup({ clients: { p1: scripted(['hang']) } });
    const run = await startRun(call);
    const release = runLock.tryTake();
    expect(release).toBeDefined();
    try {
      expect(parse(await call('get_delegate_result', { run, wait_seconds: 0 }))).toMatchObject({ run, state: 'running' });
      expect(['stopping', 'done']).toContain(parse(await call('stop_delegate', { run })).state);
    } finally {
      release!();
    }
  });

  it('BridgeLink runs a direct call while a queued action still runs, and the queue keeps its order', async () => {
    const orig = globalThis.WebSocket;
    const sockets: FakeWs[] = [];
    class FakeWs {
      static OPEN = 1;
      readyState = 1;
      sent: Record<string, unknown>[] = [];
      onmessage: ((ev: { data: string }) => void | Promise<void>) | null = null;
      onclose: ((ev: { code: number }) => void) | null = null;
      constructor() {
        sockets.push(this);
      }
      send(raw: string) {
        this.sent.push(JSON.parse(raw));
      }
      close() {}
    }
    vi.stubGlobal('WebSocket', FakeWs);
    try {
      const token = randomHex(32);
      const order: string[] = [];
      let unblock = () => {};
      const link = new BridgeLink({
        port: 1,
        token,
        onStatus: () => {},
        direct: (c) => DIRECT_DELEGATE_TOOLS.has(c.name),
        run: async (c: BridgeCall) => {
          order.push(`start ${c.id}`);
          if (c.id === 'a1') await new Promise<void>((r) => (unblock = r));
          order.push(`end ${c.id}`);
          return { text: c.id };
        },
      });
      link.start();
      const ws = sockets[0];
      const hub = randomHex();
      await ws.onmessage!({ data: JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, nonce: hub }) });
      const auth = ws.sent.find((m) => m.type === 'auth')!;
      await ws.onmessage!({ data: JSON.stringify({ type: 'ready', proof: await makeProof(token, 'hub', hub, auth.nonce as string) }) });
      const deliver = (id: string, name: string) => ws.onmessage!({ data: JSON.stringify({ type: 'call', id, name, args: {}, session: 'aaaaaaaaaaaa' }) });
      await deliver('a1', 'click');
      await deliver('a2', 'get_page');
      await deliver('g1', 'get_delegate_result');
      await deliver('s1', 'stop_delegate');
      const results = () => ws.sent.filter((m) => m.type === 'result').map((m) => m.id);
      await vi.waitFor(() => expect(results()).toEqual(['g1', 's1']));
      expect(order).not.toContain('start a2');
      unblock();
      await vi.waitFor(() => expect(results()).toEqual(['g1', 's1', 'a1', 'a2']));
      link.stop();
    } finally {
      vi.stubGlobal('WebSocket', orig);
    }
  });
});

describe('a session that ends takes its runs with it', () => {
  function lanesWith(manager: InstanceType<typeof DelegateManager>) {
    const store = new LaneStore();
    // As the panel wires it: the lanes tell the run manager, keyed by lane id.
    const lanes = new McpLanes({ store, challenge: () => {}, lifecycle: manager });
    return { store, lanes };
  }

  it('stops the running runs when the client says it is done', async () => {
    const { call, manager } = setup({ clients: { p1: scripted(['hang']), p2: scripted(['hang']) } });
    const { lanes } = lanesWith(manager);
    const got = await lanes.laneFor('aaaaaaaaaaaa', 'claude-code');
    if (!got.ok) throw new Error('no lane');
    const owner = got.lane.id;
    const run = await startRun(call, {}, owner);
    const other = await startRun(call, { model: L2 }, 'some-other-lane');
    lanes.end('aaaaaaaaaaaa');
    await vi.waitFor(() => expect(manager.records().find((r) => r.run === run)).toBeUndefined());
    expect(manager.records().find((r) => r.run === other)?.state).toBe('running');
  });

  it('stops them at once when a connection with no proven key drops', async () => {
    const { call, manager } = setup({ clients: { p1: scripted(['hang']) } });
    const { lanes } = lanesWith(manager);
    const got = await lanes.laneFor('bbbbbbbbbbbb', 'codex-mcp-client');
    if (!got.ok) throw new Error('no lane');
    await startRun(call, {}, got.lane.id);
    lanes.drop('bbbbbbbbbbbb');
    await vi.waitFor(() => expect(manager.records()).toEqual([]));
  });

  it('stops them when the link goes away (turned off, other port or token)', async () => {
    const { call, manager } = setup({ clients: { p1: scripted(['hang']) } });
    const { lanes } = lanesWith(manager);
    const got = await lanes.laneFor('cccccccccccc', 'claude-code');
    if (!got.ok) throw new Error('no lane');
    await startRun(call, {}, got.lane.id);
    lanes.endAll();
    await vi.waitFor(() => expect(manager.records()).toEqual([]));
  });
});

const { buildRunContext, RunSecrets } = await import('../../src/lib/delegate/context');
const { delegateAutoAllow } = await import('../../src/lib/bridge/delegate');
const { fakeBrowser } = await import('./delegate-fakes');

describe('a delegated run asks before risky clicks whenever its requester’s calls must (workspaces §8)', () => {
  const contextInput = (over: Partial<Parameters<typeof buildRunContext>[0]> = {}): Parameters<typeof buildRunContext>[0] => {
    const settings = baseSettings({ confirmRisky: false });
    return {
      provider: provider('p1'),
      settings,
      readSettings: async () => settings,
      vault: { vault: undefined, vaultLocked: false },
      readVault: async () => ({ vault: undefined, vaultLocked: false }),
      folders: [],
      readFolders: async () => [],
      lease: { browser: fakeBrowser() },
      waits: {
        ask: vi.fn(async () => 'once' as const),
        requestUserAction: vi.fn(async () => ({ resumed: true })),
        captchaNotice: vi.fn(() => ({ skipped: new Promise<void>(() => undefined), close: () => undefined })),
        takeResume: () => null,
      },
      secrets: new RunSecrets(),
      signal: new AbortController().signal,
      clientId: 'delegate:d1',
      conversation: {},
      ...over,
    };
  };

  it('asks with confirmRisky off while forced, and the press reaches the helper audit', async () => {
    const audit = vi.fn();
    const input = contextInput({ forceConfirm: () => true, autoAllowHook: delegateAutoAllow('Codex', audit) });
    const { ctx } = buildRunContext(input);

    expect(await ctx.confirm?.('Delete', 'click', 'example.com')).toMatchObject({ ok: true });
    expect(input.waits.ask).toHaveBeenCalledWith('Delete', 'click', 'example.com');
    expect(audit).toHaveBeenCalledWith({ type: 'audit', action: 'risky_action', details: expect.objectContaining({ decision: 'approved', kind: 'click', client: 'Codex (delegate_task)' }) });
  });

  it('reads the force again before each action: it comes on mid-run', async () => {
    let force = false;
    const { ctx } = buildRunContext(contextInput({ forceConfirm: () => force }));
    expect(ctx.confirm).toBeUndefined();
    expect((await ctx.livePolicy!()).confirm).toBeUndefined();
    force = true;
    expect((await ctx.livePolicy!()).confirm).toBeTypeOf('function');
  });

  it('delegate_task hands the requester’s force to the run', async () => {
    const force = vi.fn(() => true);
    const { call: forcedCall } = setup({ settings: baseSettings({ confirmRisky: false }), clients: { p1: scripted(['hang']) } });
    const r = await forcedCall('delegate_task', { model: L1, task: 'Delete the post' }, undefined, { forceConfirm: force });
    expect(r.error).toBeUndefined();
    expect(force).toHaveBeenCalled();
  });
});

describe('masking what a session gets back', () => {
  const LONG = 'Zq8-Secret-77-' + 'x'.repeat(60);

  it('hides the parent’s secrets in the run’s record from the start, not only in what is returned', async () => {
    const { call, manager } = setup({ clients: { p1: scripted([answer('Seen: Zq8-Secret-77 on the page')]) }, secrets: ['Zq8-Secret-77'] });
    const run = await startRun(call);
    await call('get_delegate_result', { run, wait_seconds: 30 });
    expect(manager.records()[0].answer).not.toContain('Zq8-Secret-77');
  });

  it('hides escaped, cut and URL-encoded forms of the session’s secrets and the vault’s values now', async () => {
    const quoted = 'pa"ss-Secret-99';
    const spaced = 'Zq8 Secret/77';
    const vaultValue = 'Vault-Value-1234';
    const content = [`q=${quoted}`, `cut=${LONG.slice(0, 59)}…`, `url=${encodeURIComponent(spaced)}`, `vault=${vaultValue}`].join(' | ');
    // Learned only after the run kept its answer: the final pass has to catch them.
    const later: string[] = [];
    const { call } = setup({ clients: { p1: scripted([answer(content)]) } });
    const run = await call('delegate_task', { model: L1, task: 'Read' }, 'lane-1', { secrets: () => later }).then(parse);
    await vi.waitFor(async () => expect(parse(await call('get_delegate_result', { run: run.run, wait_seconds: 0 })).state).toBe('done'));
    later.push(quoted, LONG, spaced);
    const r = await call('get_delegate_result', { run: run.run, wait_seconds: 0, detail: 'full' }, 'lane-1', {
      secrets: () => later,
      vault: async () => ({ vault: [{ key: 'pw', value: vaultValue, kind: 'secret' } as never], vaultLocked: false }),
    });
    expect(r.text).toContain('q=');
    for (const leak of ['pa\\"ss-Secret-99', quoted, LONG.slice(0, 59), encodeURIComponent(spaced), vaultValue]) expect(r.text).not.toContain(leak);
  });
});

describe('result waits are bounded', () => {
  it('lets one wait per run: another answers at once and says why', async () => {
    const { call } = setup({ clients: { p1: scripted(['hang']) } });
    const run = await startRun(call);
    const ctrl = new AbortController();
    const first = call('get_delegate_result', { run, wait_seconds: 300 }, undefined, { signal: ctrl.signal });
    const second = parse(await call('get_delegate_result', { run, wait_seconds: 300 }));
    expect(second).toMatchObject({ run, state: 'running' });
    expect(second.not_waited).toMatch(/already waiting for this run/);
    ctrl.abort();
    expect(parse(await first).not_waited).toBeUndefined();
  });

  it('lets a session wait on four runs at once at most', async () => {
    const providers = [1, 2, 3, 4, 5].map((n) => provider(`p${n}`));
    const clients = Object.fromEntries(providers.map((p) => [p.id, scripted(['hang'])]));
    const { call } = setup({ settings: baseSettings({ providers, delegateModels: providers.map((p) => p.id) }), clients, limits: { capacity: { total: 10, perConnection: 1 } } });
    const runs: string[] = [];
    for (const n of [1, 2, 3, 4, 5]) runs.push(await startRun(call, { model: `Local p${n} · model-p${n}` }));
    const ctrl = new AbortController();
    const waits = runs.slice(0, 4).map((run) => call('get_delegate_result', { run, wait_seconds: 300 }, undefined, { signal: ctrl.signal }));
    const fifth = parse(await call('get_delegate_result', { run: runs[4], wait_seconds: 300 }));
    expect(fifth.not_waited).toMatch(/already has 4/);
    // Another session is not held back by this one's waits.
    expect(parse(await call('get_delegate_result', { run: runs[4], wait_seconds: 0 }, 'lane-2'))).toMatchObject({ error: 'unknown_run' });
    ctrl.abort();
    await Promise.all(waits);
  });
});

describe('a delegate_task call cancelled while it starts', () => {
  it('stops the run, keeps no unread result and holds no place', async () => {
    const ctrl = new AbortController();
    const tabs = fakeTabs();
    tabs.lease.mockImplementationOnce(async () => {
      ctrl.abort();
      return { browser: fakeBrowser() };
    });
    const { call, manager } = setup({ tabs, clients: { p1: scripted(['hang']) } });
    const r = await call('delegate_task', { model: L1, task: 'Do it' }, undefined, { signal: ctrl.signal });
    expect(r).toEqual({ text: 'Cancelled.', error: true });
    // Its place is free at once: the same connection takes a new run.
    await startRun(call);
    await vi.waitFor(() => expect(manager.records()).toHaveLength(1));
  });

  it('starts nothing when already cancelled', async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const { call, tabs } = setup();
    expect(await call('delegate_task', { model: L1, task: 'Do it' }, undefined, { signal: ctrl.signal })).toEqual({ text: 'Cancelled.', error: true });
    expect(tabs.lease).not.toHaveBeenCalled();
  });
});

describe('stop_delegate while the run wraps up', () => {
  it('answers with the final state once it is stored, not a stale running', async () => {
    let giveBack = () => {};
    const tabs = fakeTabs();
    tabs.release.mockImplementation(() => new Promise<undefined>((r) => (giveBack = () => r(undefined))));
    const { call } = setup({ tabs, clients: { p1: scripted([answer('Done early.')]) } });
    const run = await startRun(call);
    await vi.waitFor(() => expect(tabs.release).toHaveBeenCalled());
    let answered: Record<string, unknown> | undefined;
    const stopping = call('stop_delegate', { run }).then((r) => (answered = parse(r)));
    await new Promise((r) => setTimeout(r, 20));
    expect(answered).toBeUndefined();
    giveBack();
    await stopping;
    expect(answered).toMatchObject({ run, state: 'done', reason: 'answer' });
  });
});

describe('a session that only reads or stops gets no lane made for it', () => {
  it('existingLane finds a lane only where one is, and makes none', async () => {
    const store = new LaneStore();
    const lanes = new McpLanes({ store, challenge: () => {} });
    expect(await lanes.existingLane('aaaaaaaaaaaa')).toBeUndefined();
    expect(store.list({ live: true })).toEqual([]);
    const got = await lanes.laneFor('bbbbbbbbbbbb', 'claude-code');
    if (!got.ok) throw new Error('no lane');
    expect((await lanes.existingLane('bbbbbbbbbbbb'))?.id).toBe(got.lane.id);
    expect(store.list({ live: true })).toHaveLength(1);
  });

  it('a result call with no lane answers like an unknown run', async () => {
    const { call } = setup({ clients: { p1: scripted(['hang']) } });
    const run = await startRun(call);
    expect(parse(await call('get_delegate_result', { run, wait_seconds: 0 }, 'no-lane:cccccccccccc'))).toMatchObject({ error: 'unknown_run' });
    expect(parse(await call('stop_delegate', { run }, 'no-lane:cccccccccccc'))).toMatchObject({ error: 'unknown_run' });
  });
});
