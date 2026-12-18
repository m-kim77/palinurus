import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RightedFolder } from '../../src/lib/files/rights';
import type { ChatResult } from '../../src/lib/providers/types';
import { setLang } from '../../src/lib/i18n';
import type { FolderSource } from '../../src/lib/files/store';
import type { VaultEntry } from '../../src/lib/vault/store';
import { answer, baseSettings, call, fakeBrowser, fakeTabs, provider, scripted, table, type PageOptions } from './delegate-fakes';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, attach: async () => {}, sendCommand: async () => ({}) },
  tabs: { onCreated: { addListener: () => {} } },
});
vi.mock('../../src/lib/autoallow/store', () => ({
  autoAllow: { check: vi.fn(async () => ({ allow: false, reason: 'off' })) },
}));
// The global vault is open for the chat; a delegated run must still use only what its own context holds.
vi.mock('../../src/lib/vault/store', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/lib/vault/store')>();
  return {
    ...real,
    loadVaultEntries: vi.fn(),
    loadVaultProfiles: vi.fn(),
    touchVaultActivity: vi.fn(async () => undefined),
    getVaultStatus: vi.fn(async () => 'unlocked'),
  };
});
// Records what the manager gives each run's context.
const contexts: { clientId?: string; conversation?: object }[] = [];
vi.mock('../../src/lib/agent/chat-tool-context', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/lib/agent/chat-tool-context')>();
  return {
    ...real,
    liveChatToolContext: (...args: Parameters<typeof real.liveChatToolContext>) => {
      contexts.push({ clientId: args[0].clientId, conversation: args[0].conversation });
      return real.liveChatToolContext(...args);
    },
  };
});

const { DelegateManager, clampSteps } = await import('../../src/lib/delegate/manager');
const { buildRunContext, RunSecrets } = await import('../../src/lib/delegate/context');
const { runWaits } = await import('../../src/lib/delegate/waits');
const { RunClock, realTimers } = await import('../../src/lib/delegate/clock');
const { withLatestPolicy } = await import('../../src/lib/agent/live-policy');
const { executeTool } = await import('../../src/lib/agent/tools');
const store = await import('../../src/lib/vault/store');
const { saveCapture, hasCaptures, forgetCaptures } = await import('../../src/lib/files/captures');
type StartRequest = import('../../src/lib/delegate/manager').StartRequest;
type DelegateUser = import('../../src/lib/delegate/waits').DelegateUser;
type VaultState = import('../../src/lib/agent/chat-tool-context').VaultState;

setLang('en');

const GLOBAL_SECRET = 'global-vault-secret';
const OWN_SECRET = 'context-vault-secret';
const GLOBAL_ENTRIES: VaultEntry[] = [{ key: 'pw', label: 'Password', value: GLOBAL_SECRET, kind: 'secret', origins: ['https://example.com'] }];
const OWN_ENTRIES: VaultEntry[] = [{ key: 'pw', label: 'Password', value: OWN_SECRET, kind: 'secret', origins: ['https://example.com'] }];
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const MIN = 60_000;
const OPEN: VaultState = { vault: OWN_ENTRIES, vaultLocked: false };
const NO_VAULT: VaultState = { vault: undefined, vaultLocked: false };

const loadVaultEntries = vi.mocked(store.loadVaultEntries);
const loadVaultProfiles = vi.mocked(store.loadVaultProfiles);

beforeEach(() => {
  contexts.length = 0;
  loadVaultEntries.mockReset().mockResolvedValue(GLOBAL_ENTRIES);
  loadVaultProfiles.mockReset().mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
  forgetCaptures(undefined);
});

interface Setup {
  clients?: Record<string, ReturnType<typeof scripted>>;
  page?: PageOptions;
  user?: Partial<DelegateUser>;
  identity?: () => Promise<never[]>;
  settings?: ReturnType<typeof baseSettings>;
  handOver?: ConstructorParameters<typeof DelegateManager>[0]['handOver'];
}

function setup(opts: Setup = {}) {
  const tabs = fakeTabs(opts.page);
  const user: DelegateUser = { ask: async () => 'once', ...opts.user };
  const identity = vi.fn(opts.identity ?? (async () => []));
  const manager = new DelegateManager({
    settings: async () => opts.settings ?? baseSettings(),
    tabs,
    user,
    client: (p) => opts.clients?.[p.id] ?? scripted([answer('done')]),
    identity,
    handOver: opts.handOver,
  });
  const request = (over: Partial<StartRequest> = {}): StartRequest => ({
    requester: { session: 's1', client: 'Claude Code' },
    connection: 'p1',
    task: 'do it',
    vault: async () => OPEN,
    ...over,
  });
  return { manager, tabs, identity, request };
}

async function finished(manager: InstanceType<typeof DelegateManager>, run: string, session = 's1') {
  await vi.waitFor(() => expect(manager.records().find((r) => r.run === run)?.state).toBe('done'));
  return manager.wait(session, run, { timeoutMs: 300_000 });
}

async function started(manager: InstanceType<typeof DelegateManager>, req: StartRequest) {
  const res = await manager.start(req);
  if (!res.ok) throw new Error(`start failed: ${res.error}`);
  return res.record;
}

const passwordField: PageOptions['methods'] = {
  refOriginInfo: () => ({ ok: true, origin: 'https://example.com', inputType: 'password', tag: 'input' }),
  fieldState: () => ({ found: true, tag: 'input', inputType: 'password', role: 'textbox' }),
};

describe('the vault of a delegated run', () => {
  it('fill_saved takes its entries from the context, not from the global vault', async () => {
    const fillSaved = vi.fn(async () => undefined);
    const { manager, request } = setup({ page: { methods: { ...passwordField, fillSaved } }, clients: { p1: scripted([call('fill_saved', { ref: 1, key: 'pw' }), answer('done')]) } });
    const rec = await started(manager, request());

    const done = await finished(manager, rec.run);

    expect(done?.steps[0]).toMatchObject({ tool: 'fill_saved', ok: true });
    expect(fillSaved).toHaveBeenCalledWith(1, OWN_SECRET, expect.anything());
    expect(loadVaultEntries).not.toHaveBeenCalled();
    expect(JSON.stringify(done)).not.toContain(OWN_SECRET);
  });

  it.each([
    ['not open (no entries)', NO_VAULT],
    ['locked', { vault: undefined, vaultLocked: true }],
  ])('fill_saved is refused when the context vault is %s, though the global vault is open', async (_name, state) => {
    const fillSaved = vi.fn(async () => undefined);
    const { manager, request } = setup({ page: { methods: { ...passwordField, fillSaved } }, clients: { p1: scripted([call('fill_saved', { ref: 1, key: 'pw' }), answer('done')]) } });
    const rec = await started(manager, request({ vault: async () => state }));

    const done = await finished(manager, rec.run);

    expect(done?.steps[0]).toMatchObject({ tool: 'fill_saved', ok: false });
    expect(done?.steps[0].result).toMatch(/locked or empty/);
    expect(fillSaved).not.toHaveBeenCalled();
    expect(loadVaultEntries).not.toHaveBeenCalled();
  });

  it('fill_form with a saved value is refused the same way', async () => {
    const fillSaved = vi.fn(async () => undefined);
    const call1 = call('fill_form', { fields: [{ ref: 1, saved: 'pw' }] });
    const { manager, request } = setup({ page: { methods: { ...passwordField, fillSaved } }, clients: { p1: scripted([call1, answer('done')]) } });
    const rec = await started(manager, request({ vault: async () => ({ vault: undefined, vaultLocked: true }) }));

    const done = await finished(manager, rec.run);

    expect(done?.steps[0].result).toMatch(/locked or empty/);
    expect(fillSaved).not.toHaveBeenCalled();
    expect(loadVaultEntries).not.toHaveBeenCalled();
  });

  it('is never offered an unlock', () => {
    const waits = fakeWaits();
    const input = contextInput({ waits });

    const { ctx } = buildRunContext(input);

    expect(ctx.unlockVault).toBeUndefined();
  });

  it('carries the run lane as its workspace, so slow-tab issues show on that lane', () => {
    const { ctx } = buildRunContext(contextInput({ lease: { browser: fakeBrowser(), workspace: { lane: 'run-lane', name: 'Model (delegated)' } } }));

    expect(ctx.workspace).toEqual({ lane: 'run-lane', name: 'Model (delegated)' });
  });

  it('closes when the parent’s vault cannot be read mid-run: the last state is not kept', async () => {
    let broken = false;
    const fillSaved = vi.fn(async () => undefined);
    const page: PageOptions = {
      methods: {
        ...passwordField,
        fillSaved,
        scroll: () => {
          broken = true;
          return 'scrolled';
        },
      },
    };
    const client = scripted([call('scroll', { direction: 'down' }), call('fill_saved', { ref: 1, key: 'pw' }), answer('done')]);
    const { manager, request } = setup({ page, clients: { p1: client } });
    const rec = await started(manager, request({ vault: async () => (broken ? Promise.reject(new Error('storage down')) : OPEN) }));

    const done = await finished(manager, rec.run);

    expect(done?.steps.map((s) => s.tool)).toEqual(['scroll', 'fill_saved']);
    expect(done?.steps[1]).toMatchObject({ ok: false });
    expect(done?.steps[1].result).toMatch(/locked or empty/);
    expect(fillSaved).not.toHaveBeenCalled();
  });

  it('closes within one reply when the vault is taken away between its calls', async () => {
    let state: VaultState = OPEN;
    const fillSaved = vi.fn(async () => undefined);
    const page: PageOptions = {
      methods: {
        ...passwordField,
        fillSaved,
        scroll: () => {
          state = { vault: undefined, vaultLocked: true };
          return 'scrolled';
        },
      },
    };
    const reply: ChatResult = {
      content: '',
      toolCalls: [
        { id: 'a', name: 'scroll', arguments: { direction: 'down' } },
        { id: 'b', name: 'fill_saved', arguments: { ref: 1, key: 'pw' } },
      ],
    };
    const { manager, request } = setup({ page, clients: { p1: scripted([reply, answer('done')]) } });
    const rec = await started(manager, request({ vault: async () => state }));

    const done = await finished(manager, rec.run);

    expect(done?.steps[1]).toMatchObject({ tool: 'fill_saved', ok: false });
    expect(fillSaved).not.toHaveBeenCalled();
  });
});

describe('saved identity profiles of a delegated run', () => {
  it('are read only when the parent’s vault is open', async () => {
    const identity = vi.fn(async (): Promise<never[]> => []);
    const { manager, request } = setup({ identity });

    await started(manager, request({ vault: async () => NO_VAULT }));
    await started(manager, request({ vault: async () => ({ vault: undefined, vaultLocked: true }), connection: 'p2' }));
    expect(identity).not.toHaveBeenCalled();
    await started(manager, request({ vault: async () => OPEN, connection: 'p3' }));

    expect(identity).toHaveBeenCalledTimes(1);
  });

  it('fill_identity does not read the global profiles when the context vault is not open', async () => {
    const { manager, request } = setup({ clients: { p1: scripted([call('fill_identity', {}), answer('done')]) } });
    const rec = await started(manager, request({ vault: async () => ({ vault: undefined, vaultLocked: true }) }));

    const done = await finished(manager, rec.run);

    expect(done?.steps[0]).toMatchObject({ tool: 'fill_identity', ok: false });
    expect(done?.steps[0].result).toMatch(/locked or empty/);
    expect(loadVaultProfiles).not.toHaveBeenCalled();
  });

  it('are dropped from the context when a refresh or a live read finds the vault locked or unreadable', async () => {
    const hints = [{ label: 'Me', sites: ['example.com'] }] as never;
    let read: () => Promise<VaultState> = async () => OPEN;
    const { ctx, refresh } = buildRunContext(contextInput({ identity: hints, readVault: () => read() }));
    expect(ctx.identity).toBe(hints);

    read = async () => ({ vault: undefined, vaultLocked: true });
    const locked = await refresh(ctx);
    read = async () => Promise.reject(new Error('down'));
    const unreadable = await refresh(ctx);
    const underLive = await withLatestPolicy(ctx);

    expect(locked.identity).toBeUndefined();
    expect(unreadable.identity).toBeUndefined();
    expect(unreadable.vault).toBeUndefined();
    expect(unreadable.vaultLocked).toBe(true);
    expect(underLive.identity).toBeUndefined();
    expect(underLive.vault).toBeUndefined();
  });
});

describe('the context of a delegated run', () => {
  it('is never unattended and has the chat’s approvals', () => {
    const { ctx } = buildRunContext(contextInput());

    expect(ctx.unattended).toBeFalsy();
    expect(ctx.delegated).toBe(true);
    for (const hook of [ctx.confirm, ctx.confirmUpload, ctx.confirmEval, ctx.confirmResend, ctx.requestUserAction, ctx.captchaNotice]) expect(hook).toBeTypeOf('function');
  });

  it('has the run’s own client id and the session’s conversation', () => {
    const conversation = {};

    const { ctx } = buildRunContext(contextInput({ clientId: 'delegate:d7', conversation }));

    expect(ctx.clientId).toBe('delegate:d7');
    expect(ctx.conversation).toBe(conversation);
  });
});

describe('captures and the read store per run', () => {
  it('gives each run its own client id, apart from the chat’s', async () => {
    const { manager, request } = setup({ clients: { p1: scripted(['hang']), p2: scripted(['hang']) } });
    const a = await started(manager, request({ connection: 'p1' }));
    const b = await started(manager, request({ connection: 'p2', requester: { session: 's2', client: 'Codex' } }));

    expect(contexts.map((c) => c.clientId)).toEqual([`delegate:${a.run}`, `delegate:${b.run}`]);
    manager.stop('s1', a.run);
    manager.stop('s2', b.run);
  });

  it('does not show the chat’s captures to a delegated run', async () => {
    await saveCapture(undefined, 'chat.png', PNG);
    const { manager, request } = setup({ clients: { p1: scripted([call('list_files', {}), call('read_file', { path: '@captures/chat.png' }), answer('done')]) } });
    const rec = await started(manager, request());

    const done = await finished(manager, rec.run);

    expect(done?.steps[0].result).toBe('No files.');
    expect(done?.steps[1]).toMatchObject({ ok: false });
    expect(done?.steps[1].result).toMatch(/not found/i);
    expect(hasCaptures(undefined)).toBe(true);
  });

  it('forgets a run’s captures when it ends', async () => {
    const { manager, request } = setup({ clients: { p1: scripted(['hang']) } });
    const rec = await started(manager, request());
    await saveCapture(`delegate:${rec.run}`, 'mine.png', PNG);
    expect(hasCaptures(`delegate:${rec.run}`)).toBe(true);

    manager.stop('s1', rec.run);
    await finished(manager, rec.run);

    expect(hasCaptures(`delegate:${rec.run}`)).toBe(false);
  });

  it('hands over the run’s captures to the requester before they are forgotten, and records them as artifacts', async () => {
    const handOver = vi.fn(({ client }: { client: string }) => (hasCaptures(client) ? [{ id: 'a1', run: 'dx', path: '@captures/mine.png' }] : []));
    const { manager, request } = setup({ clients: { p1: scripted(['hang']) }, handOver });
    const rec = await started(manager, request());
    await saveCapture(`delegate:${rec.run}`, 'mine.png', PNG);

    manager.stop('s1', rec.run);
    const done = await finished(manager, rec.run);

    expect(handOver).toHaveBeenCalledWith({ run: rec.run, requester: { session: 's1', client: 'Claude Code' }, client: `delegate:${rec.run}` });
    expect(done?.artifacts).toEqual([{ id: 'a1', run: 'dx', path: '@captures/mine.png' }]);
    expect(hasCaptures(`delegate:${rec.run}`)).toBe(false);
  });

  it('survives a hand-over that fails: the run still ends, without artifacts', async () => {
    const { manager, request } = setup({ clients: { p1: scripted(['hang']) }, handOver: () => { throw new Error('boom'); } });
    const rec = await started(manager, request());

    manager.stop('s1', rec.run);
    const done = await finished(manager, rec.run);

    expect(done?.state).toBe('done');
    expect(done?.artifacts).toBeUndefined();
  });

  it('forgets the captures of a session’s runs when the session ends', async () => {
    const { manager, request } = setup({ clients: { p1: scripted(['stuck']) } });
    const rec = await started(manager, request());
    await saveCapture(`delegate:${rec.run}`, 'mine.png', PNG);

    manager.endSession('s1');

    expect(hasCaptures(`delegate:${rec.run}`)).toBe(false);
  });

  it('forgets the captures of a start that failed', async () => {
    const tabs = fakeTabs();
    tabs.lease.mockRejectedValueOnce(new Error('no tab'));
    const manager = new DelegateManager({ settings: async () => baseSettings(), tabs, user: { ask: async () => 'once' }, client: () => scripted([]) });
    await saveCapture('delegate:d1', 'early.png', PNG);

    await manager.start({ requester: { session: 's1', client: 'x' }, connection: 'p1', task: 't', vault: async () => OPEN });

    expect(hasCaptures('delegate:d1')).toBe(false);
  });
});

describe('the folders of a delegated run follow the parent at every tool call', () => {
  const folder: FolderSource = { id: 'f1', name: 'docs', kind: 'memory', files: new Map([['a.txt', new File(['A'], 'a.txt')]]), permission: 'granted', addedAt: 0 };
  const ro: RightedFolder = { folder, right: 'ro' };

  it('applies a revoked folder before the next call of the same reply, not only between model calls', async () => {
    let parent: RightedFolder[] = [ro];
    const { ctx } = buildRunContext(contextInput({ folders: [ro], readFolders: async () => parent }));

    const before = await executeTool('list_files', {}, ctx);
    parent = [];
    const after = await executeTool('list_files', {}, ctx);

    expect(before.text).toContain('docs/a.txt');
    expect(after.text).toBe('No files.');
  });

  it('gives no folders when the parent cannot be read: never the previous ones', async () => {
    let broken = false;
    const { ctx, refresh } = buildRunContext(contextInput({ folders: [ro], readFolders: async () => (broken ? Promise.reject(new Error('gone')) : [ro]) }));
    expect((await refresh(ctx)).folderRights?.()).toEqual([ro]);

    broken = true;
    const next = await refresh(ctx);
    const out = await executeTool('list_files', {}, ctx);

    expect(next.folderRights?.()).toEqual([]);
    expect(out.text).toBe('No files.');
  });
});

describe('a CAPTCHA wait', () => {
  function host(over: Partial<Parameters<typeof runWaits>[0]> = {}) {
    const ctrl = new AbortController();
    const end = vi.fn();
    const clock = new RunClock(60 * MIN, () => undefined, realTimers);
    const waitHost = { run: 'd1', signal: ctrl.signal, clock, timers: realTimers, limitMs: 10 * MIN, mask: (s: string) => s, changed: vi.fn(), end, ...over };
    return { ctrl, end, clock, waitHost };
  }
  const notice = { tabId: 1, tabTitle: 'Tab', origin: 'https://example.com', label: 'reCAPTCHA' };
  function surface() {
    let skip: () => void = () => undefined;
    const handle = { skipped: new Promise<void>((resolve) => (skip = resolve)), close: vi.fn() };
    const captcha = vi.fn((_run: string, _n: typeof notice, _signal: AbortSignal) => handle);
    return { handle, captcha, skip: () => skip() };
  }

  it('resumes the run when the user solved it', () => {
    const { waitHost, clock } = host();
    const { captcha, handle } = surface();
    const waits = runWaits(waitHost, { ask: async () => 'once', captcha });

    const notice1 = waits.captchaNotice(notice);
    notice1.close();

    expect(waits.takeResume()).toEqual({ resumed: true });
    expect(handle.close).toHaveBeenCalledTimes(1);
    clock.stop();
  });

  it('does not report Skip as resumed by the user', async () => {
    const { waitHost, clock } = host();
    const { captcha, skip } = surface();
    const waits = runWaits(waitHost, { ask: async () => 'once', captcha });

    const handle = waits.captchaNotice(notice);
    skip();
    await handle.skipped;
    handle.close();

    expect(waits.takeResume()).toBeNull();
    clock.stop();
  });

  it('gives the panel the wait’s signal and closes the notice when the wait expires, even if the page check never returns', async () => {
    vi.useFakeTimers();
    const { waitHost, end, clock } = host();
    const { captcha, handle } = surface();
    const waits = runWaits(waitHost, { ask: async () => 'once', captcha });

    waits.captchaNotice(notice);
    const signal = captcha.mock.calls[0][2];
    await vi.advanceTimersByTimeAsync(10 * MIN);

    expect(signal.aborted).toBe(true);
    expect(handle.close).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledWith('timeout', 'user');
    clock.stop();
  });

  it('closes the notice when the run is stopped or cut off, even if the page check never returns', () => {
    const { waitHost, ctrl, clock } = host();
    const { captcha, handle } = surface();
    const waits = runWaits(waitHost, { ask: async () => 'once', captcha });

    waits.captchaNotice(notice);
    ctrl.abort();

    expect(handle.close).toHaveBeenCalledTimes(1);
    expect(waits.takeResume()).toBeNull();
    clock.stop();
  });
});

describe('reasons and steps', () => {
  it('keeps a timeout a timeout when the run must be cut off, and marks the forced end', async () => {
    vi.useFakeTimers();
    const { manager, request } = setup({ clients: { p1: scripted(['stuck']) } });
    const rec = await started(manager, request());

    await vi.advanceTimersByTimeAsync(30 * MIN + 10_000);
    const done = manager.get('s1', rec.run);

    expect(done).toMatchObject({ state: 'done', reason: 'timeout', timeoutScope: 'execution', forcedEnd: true });
  });

  it('keeps an approval timeout, too', async () => {
    vi.useFakeTimers();
    const ask = vi.fn(() => new Promise<'once'>(() => undefined));
    const client = scripted([call('evaluate_js', { expression: '1' })]);
    const { manager, request } = setup({ user: { ask }, settings: baseSettings({ toolGroups: { dev: true } }), clients: { p1: client } });
    const rec = await started(manager, request());

    await vi.advanceTimersByTimeAsync(10 * MIN);
    const done = manager.get('s1', rec.run);

    expect(done).toMatchObject({ state: 'done', reason: 'timeout', timeoutScope: 'approval' });
    expect(done?.forcedEnd).toBeUndefined();
  });

  it.each([[Number.NaN], [Number.POSITIVE_INFINITY], [undefined]])('treats max_steps %s as not given', (n) => {
    expect(clampSteps(n)).toBeUndefined();
  });

  it('clamps max_steps to 1–100', () => {
    expect([clampSteps(0), clampSteps(2.6), clampSteps(5000)]).toEqual([1, 3, 100]);
  });

  it('uses the chat’s step limit when max_steps is NaN, instead of stopping before the first model call', async () => {
    const client = scripted([table(), answer('never reached')]);
    const { manager, request } = setup({ settings: baseSettings({ stepLimit: 1 }), clients: { p1: client } });
    const rec = await started(manager, request({ maxSteps: Number.NaN }));

    const done = await finished(manager, rec.run);

    expect(client.calls).toBe(1);
    expect(done).toMatchObject({ reason: 'max-steps' });
    expect(done?.maxSteps).toBeUndefined();
  });
});

describe('the conversation of a session’s runs', () => {
  it('is one object for all runs of a session, another for another session, and a new one after the session ends', async () => {
    const { manager, request } = setup({ clients: { p1: scripted([answer('1'), answer('2'), answer('3')]) } });
    const a = await started(manager, request());
    await finished(manager, a.run);
    const b = await started(manager, request());
    await finished(manager, b.run);
    manager.get('s1', a.run);
    manager.get('s1', b.run);
    const other = await started(manager, request({ requester: { session: 's2', client: 'Codex' } }));
    await finished(manager, other.run, 's2');
    manager.endSession('s1');
    const again = await started(manager, request());

    const [first, second, third, fourth] = contexts.map((c) => c.conversation);
    expect(first).toBeDefined();
    expect(second).toBe(first);
    expect(third).not.toBe(first);
    expect(fourth).not.toBe(first);
    manager.stop('s1', again.run);
  });
});

function fakeWaits() {
  return {
    ask: vi.fn(async () => 'once' as const),
    requestUserAction: vi.fn(async () => ({ resumed: true })),
    captchaNotice: vi.fn(() => ({ skipped: new Promise<void>(() => undefined), close: () => undefined })),
    takeResume: () => null,
  };
}

function contextInput(over: Partial<Parameters<typeof buildRunContext>[0]> = {}): Parameters<typeof buildRunContext>[0] {
  const settings = baseSettings();
  return {
    provider: provider('p1'),
    settings,
    readSettings: async () => settings,
    vault: OPEN,
    readVault: async () => OPEN,
    folders: [],
    readFolders: async () => [],
    lease: { browser: fakeBrowser() },
    waits: fakeWaits(),
    secrets: new RunSecrets(),
    signal: new AbortController().signal,
    clientId: 'delegate:d1',
    conversation: {},
    ...over,
  };
}
