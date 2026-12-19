import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';

interface FakePort {
  name: string;
  posted: unknown[];
  disconnected: boolean;
  postMessage: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  onMessage: { addListener: (fn: (msg: unknown) => void) => void; removeListener: (fn: (msg: unknown) => void) => void };
  onDisconnect: { addListener: (fn: () => void) => void; removeListener: (fn: () => void) => void };
  emitMessage: (msg: unknown) => void;
  emitDisconnect: (lastErrorMessage?: string) => void;
}

let lastError: { message: string } | undefined;
let permissionGranted = false;
let nativePorts: FakePort[] = [];
let badgeText = '';
let badgeColor = '';
const notificationsCreated = new Map<string, chrome.notifications.NotificationOptions>();
const sessionStore: Record<string, unknown> = {};
const localStore: Record<string, unknown> = {};

function makePort(name: string): FakePort {
  const msgListeners = new Set<(msg: unknown) => void>();
  const discListeners = new Set<() => void>();
  const posted: unknown[] = [];
  const port: FakePort = {
    name,
    posted,
    disconnected: false,
    postMessage: vi.fn((msg: unknown) => {
      if (port.disconnected) throw new Error('Port disconnected');
      posted.push(msg);
    }),
    disconnect: vi.fn(() => {
      port.disconnected = true;
    }),
    onMessage: {
      addListener: (fn) => msgListeners.add(fn),
      removeListener: (fn) => msgListeners.delete(fn),
    },
    onDisconnect: {
      addListener: (fn) => discListeners.add(fn),
      removeListener: (fn) => discListeners.delete(fn),
    },
    emitMessage: (msg) => {
      for (const fn of msgListeners) fn(msg);
    },
    emitDisconnect: (errMsg) => {
      port.disconnected = true;
      lastError = errMsg ? { message: errMsg } : undefined;
      for (const fn of discListeners) fn();
      lastError = undefined;
    },
  };
  return port;
}

const connectNative = vi.fn((host: string) => {
  if (!permissionGranted) throw new Error('Missing nativeMessaging permission');
  const port = makePort(host);
  nativePorts.push(port);
  return port;
});

vi.stubGlobal('chrome', {
  runtime: {
    get lastError() {
      return lastError;
    },
    getManifest: () => ({ version: '0.1.3' }),
    getURL: (p: string) => `chrome-extension://ext/${p}`,
    connectNative,
  },
  permissions: {
    contains: vi.fn(async () => permissionGranted),
  },
  action: {
    setBadgeText: vi.fn(async ({ text }: { text: string }) => {
      badgeText = text;
    }),
    setBadgeBackgroundColor: vi.fn(async ({ color }: { color: string }) => {
      badgeColor = color;
    }),
  },
  notifications: {
    create: vi.fn(async (id: string, opts: chrome.notifications.NotificationOptions) => {
      notificationsCreated.set(id, opts);
      return id;
    }),
    clear: vi.fn(async (id: string) => {
      notificationsCreated.delete(id);
      return true;
    }),
  },
  storage: {
    local: {
      get: vi.fn(async (key: string) => (key in localStore ? { [key]: structuredClone(localStore[key]) } : {})),
      set: vi.fn(async (items: Record<string, unknown>) => {
        Object.assign(localStore, structuredClone(items));
      }),
      remove: vi.fn(async (key: string) => {
        delete localStore[key];
      }),
    },
    session: {
      setAccessLevel: vi.fn(async () => {}),
      get: vi.fn(async (key?: string | string[]) => Object.fromEntries([key ?? []].flat().filter((k) => k in sessionStore).map((k) => [k, structuredClone(sessionStore[k])]))),
      set: vi.fn(async (items: Record<string, unknown>) => {
        Object.assign(sessionStore, structuredClone(items));
      }),
      remove: vi.fn(async (key: string | string[]) => {
        for (const k of [key].flat()) delete sessionStore[k];
      }),
    },
  },
});

const { BADGE_COLORS, BADGE_TEXT, BadgeController } = await import('../../src/lib/badge');
const { NotificationController } = await import('../../src/lib/native/notifications');
const { SESSION_VALUES_KEY, getSessionValue, setSessionValue, setSessionValues, listSessionValues } = await import('../../src/lib/native/session-values');
const { NativeHostManager } = await import('../../src/lib/native/host');

describe('NativeHostManager', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setLang('ko');
    lastError = undefined;
    permissionGranted = false;
    nativePorts = [];
    badgeText = '';
    badgeColor = '';
    notificationsCreated.clear();
    for (const k of Object.keys(sessionStore)) delete sessionStore[k];
    for (const k of Object.keys(localStore)) delete localStore[k];
    connectNative.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(opts?: { sidePanelOpen?: () => boolean }) {
    const badge = new BadgeController();
    let host!: InstanceType<typeof NativeHostManager>;
    const notifications = new NotificationController({
      isPanelOpen: () => (opts?.sidePanelOpen?.() ?? false) || host.hasPanelPorts(),
    });
    host = new NativeHostManager({ badge, notifications });
    return { badge, notifications, host };
  }

  it('refuses to connect without nativeMessaging permission, connects immediately on permission grant, and disconnects on revoke', async () => {
    const { host } = setup();

    // No permission yet -> connect fails cleanly
    await expect(host.connect()).resolves.toBe(false);
    expect(connectNative).not.toHaveBeenCalled();
    expect(host.getStatus().state).toBe('disconnected');

    // Runtime permission granted -> connects immediately and sends hello
    permissionGranted = true;
    await host.handlePermissionAdded({ permissions: ['nativeMessaging'] });
    expect(connectNative).toHaveBeenCalledWith('com.palinurus.helper');
    expect(host.getStatus().state).toBe('connected');
    expect(nativePorts[0].posted).toEqual([{ type: 'hello', version: '0.1.3' }]);

    nativePorts[0].emitMessage({ type: 'started', session_id: 's1', workspace_id: 'w1', agent: 'claude' });
    // Store a session value to verify revoke wipes it
    await setSessionValue('phone', '010-1234-5678');

    // Runtime permission revoked -> disconnects immediately, clears session values, and refuses reconnect
    permissionGranted = false;
    await host.handlePermissionRemoved({ permissions: ['nativeMessaging'] });
    expect(nativePorts[0].disconnect).toHaveBeenCalledTimes(1);
    expect(host.getStatus().state).toBe('disconnected');
    await expect(getSessionValue('phone')).resolves.toBeUndefined();
    expect(localStore['terminalEndedSession']).toEqual({ workspace_id: 'w1', agent: 'claude', ended_at: expect.any(String) });
    await expect(host.connect()).resolves.toBe(false);
    expect(connectNative).toHaveBeenCalledTimes(1);
  });

  it('queues audit events while disconnected and sends them in order once connected', async () => {
    const { host } = setup();
    await host.recordAudit({ type: 'audit', action: 'first' });
    await host.recordAudit({ type: 'audit', action: 'second' });
    expect(connectNative).not.toHaveBeenCalled();

    permissionGranted = true;
    await host.connect();
    await vi.advanceTimersByTimeAsync(0);
    const sent = nativePorts[0].posted.filter((m) => (m as { type: string }).type === 'audit');
    expect(sent.map((m) => (m as { action: string }).action)).toEqual(['first', 'second']);

    await host.recordAudit({ type: 'audit', action: 'third' });
    expect(nativePorts[0].posted.at(-1)).toMatchObject({ type: 'audit', action: 'third' });
  });

  it('queues an audit event a panel sends while the helper is absent and delivers it after connect', async () => {
    const { host } = setup();
    const panelPort = makePort('terminal');
    host.attachPanelPort(panelPort as unknown as chrome.runtime.Port);
    panelPort.emitMessage({ kind: 'audit', event: { type: 'audit', action: 'risky_action', details: { decision: 'approved', kind: 'click' } } });
    await vi.advanceTimersByTimeAsync(0);
    expect(panelPort.posted.some((m) => (m as { kind: string }).kind === 'error')).toBe(false);
    expect(connectNative).not.toHaveBeenCalled();

    permissionGranted = true;
    await host.connect();
    await vi.advanceTimersByTimeAsync(0);
    const sent = nativePorts[0].posted.filter((m) => (m as { type: string }).type === 'audit');
    expect(sent).toEqual([expect.objectContaining({ action: 'risky_action', details: { decision: 'approved', kind: 'click' } })]);
  });

  it('ignores a panel audit message whose event is not an audit', async () => {
    const { host } = setup();
    const panelPort = makePort('terminal');
    host.attachPanelPort(panelPort as unknown as chrome.runtime.Port);
    panelPort.emitMessage({ kind: 'audit', event: { type: 'stop', session_id: 's1' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(localStore['nativeAuditQueue']).toBeUndefined();
  });

  it('drops pty_output events while the panel is closed and relays them when a panel port is connected', async () => {
    permissionGranted = true;
    const { host } = setup();
    await host.connect();
    const native = nativePorts[0];

    native.emitMessage({ type: 'started', session_id: 's1', workspace_id: 'w1', agent: 'claude' });
    // Panel is closed: pty_output must be dropped, never buffered for later replay by SW
    native.emitMessage({ type: 'event', session_id: 's1', event: 'pty_output', data: 'aGVsbG8=' });

    // Panel opens and connects a terminal port
    const panelPort = makePort('terminal');
    host.attachPanelPort(panelPort as unknown as chrome.runtime.Port);

    // Panel receives current status snapshot only (not the dropped pty_output)
    expect(panelPort.posted).toHaveLength(1);
    expect(panelPort.posted[0]).toMatchObject({
      kind: 'status',
      state: 'connected',
      session: { session_id: 's1', workspace_id: 'w1', agent: 'claude' },
    });

    // While panel is open, new pty_output and the replay it asked for are relayed
    panelPort.emitMessage({ kind: 'helper', message: { type: 'replay', session_id: 's1' } });
    native.emitMessage({ type: 'replay', session_id: 's1', data: 'aGVsbG8=', seq: 0, done: true });
    native.emitMessage({ type: 'event', session_id: 's1', event: 'pty_output', data: 'd29ybGQ=' });
    expect(panelPort.posted[1]).toEqual({
      kind: 'helper',
      message: { type: 'replay', session_id: 's1', data: 'aGVsbG8=', seq: 0, done: true },
    });
    expect(panelPort.posted[2]).toEqual({
      kind: 'helper',
      message: { type: 'event', session_id: 's1', event: 'pty_output', data: 'd29ybGQ=' },
    });

    // Panel closes: native port stays connected, subsequent pty_output is dropped again
    panelPort.emitDisconnect();
    expect(native.disconnected).toBe(false);
    native.emitMessage({ type: 'event', session_id: 's1', event: 'pty_output', data: 'YWZ0ZXI=' });
    expect(panelPort.posted).toHaveLength(3);
  });

  describe('pick_folder', () => {
    async function twoPanels() {
      permissionGranted = true;
      const { host } = setup();
      await host.connect();
      const native = nativePorts[0];
      const a = makePort('terminal');
      const b = makePort('terminal');
      host.attachPanelPort(a as unknown as chrome.runtime.Port);
      host.attachPanelPort(b as unknown as chrome.runtime.Port);
      a.posted.length = 0;
      b.posted.length = 0;
      return { host, native, a, b };
    }
    const picked = (id: string) => ({ type: 'folder_picked', request_id: id, path: '/Users/me/Work', name: 'Work' });

    it('sends the request on and the answers only to the panel that asked', async () => {
      const { native, a, b } = await twoPanels();
      a.emitMessage({ kind: 'helper', message: { type: 'pick_folder', request_id: 'r1', kind: 'project', extra: 1 } });
      expect(native.posted.at(-1)).toEqual({ type: 'pick_folder', request_id: 'r1', kind: 'project' });

      native.emitMessage(picked('r1'));
      expect(a.posted).toEqual([{ kind: 'helper', message: picked('r1') }]);
      expect(b.posted).toEqual([]);
    });

    it('routes a cancel and an error with a request id the same way, never to the other panel', async () => {
      const { native, a, b } = await twoPanels();
      a.emitMessage({ kind: 'helper', message: { type: 'pick_folder', request_id: 'a1' } });
      native.emitMessage({ type: 'folder_pick_cancelled', request_id: 'a1' });
      b.emitMessage({ kind: 'helper', message: { type: 'pick_folder', request_id: 'b1' } });
      native.emitMessage({ type: 'error', code: 'folder_not_allowed', message: 'x', request_id: 'b1', reason: '고를 수 없습니다.' });
      expect(a.posted).toEqual([{ kind: 'helper', message: { type: 'folder_pick_cancelled', request_id: 'a1' } }]);
      expect(b.posted).toEqual([
        { kind: 'helper', message: { type: 'error', code: 'folder_not_allowed', message: 'x', request_id: 'b1', reason: '고를 수 없습니다.' } },
      ]);
    });

    it('answers a request with no id by an id of its own, which the panel does not see', async () => {
      const { native, a, b } = await twoPanels();
      a.emitMessage({ kind: 'helper', message: { type: 'pick_folder' } });
      const sent = native.posted.at(-1) as { type: string; request_id?: string };
      expect(sent.type).toBe('pick_folder');
      expect(sent.request_id).toMatch(/^sw-\d+$/);

      native.emitMessage(picked(sent.request_id!));
      expect(a.posted).toEqual([{ kind: 'helper', message: { type: 'folder_picked', path: '/Users/me/Work', name: 'Work' } }]);
      expect(b.posted).toEqual([]);

      // Its own ids never collide with one a panel chose.
      b.emitMessage({ kind: 'helper', message: { type: 'pick_folder', request_id: 'sw-2' } });
      a.emitMessage({ kind: 'helper', message: { type: 'pick_folder' } });
      expect((native.posted.at(-1) as { request_id: string }).request_id).not.toBe('sw-2');
    });

    it('routes conversation text once, only to the requesting panel', async () => {
      const { native, a, b } = await twoPanels();
      const request = { type: 'read_conversation', session_id: 'sid', request_id: 'chat-1' };
      a.emitMessage({ kind: 'helper', message: { ...request, path: '/ignored' } });
      expect(native.posted.at(-1)).toEqual(request);
      const answer = { ...request, type: 'conversation', available: true, busy: false, messages: [{ role: 'assistant', text: 'private' }] };
      native.emitMessage(answer);
      native.emitMessage(answer);
      expect(a.posted).toEqual([{ kind: 'helper', message: answer }]);
      expect(b.posted).toEqual([]);
    });

    it('sends check_folders on and its answer only to the panel that asked', async () => {
      const { native, a, b } = await twoPanels();
      a.emitMessage({ kind: 'helper', message: { type: 'check_folders', request_id: 'chk-1', paths: ['/Users/me/a'], extra: 1 } });
      expect(native.posted.at(-1)).toEqual({ type: 'check_folders', request_id: 'chk-1', paths: ['/Users/me/a'] });
      const answer = { type: 'folders_checked', request_id: 'chk-1', results: [{ path: '/Users/me/a', state: 'ok', canonical: '/Users/me/a' }] };
      native.emitMessage(answer);
      expect(a.posted).toEqual([{ kind: 'helper', message: answer }]);
      expect(b.posted).toEqual([]);
      // A refusal with the request id goes the same way, and a late answer is dropped.
      b.emitMessage({ kind: 'helper', message: { type: 'check_folders', request_id: 'chk-2', paths: [] } });
      native.emitMessage({ type: 'error', code: 'too_many_folders', message: 'x', request_id: 'chk-2' });
      native.emitMessage(answer);
      expect(b.posted).toEqual([{ kind: 'helper', message: expect.objectContaining({ type: 'error', code: 'too_many_folders', request_id: 'chk-2' }) }]);
      expect(a.posted).toHaveLength(1);
    });

    it('drops an answer once it was delivered, and an answer nobody asked for', async () => {
      const { native, a, b } = await twoPanels();
      a.emitMessage({ kind: 'helper', message: { type: 'pick_folder', request_id: 'r1' } });
      native.emitMessage(picked('r1'));
      native.emitMessage(picked('r1'));
      native.emitMessage(picked('nobody'));
      native.emitMessage({ type: 'folder_pick_cancelled' });
      native.emitMessage({ type: 'error', code: 'pick_failed', message: 'x', request_id: 'nobody' });
      expect(a.posted).toHaveLength(1);
      expect(b.posted).toEqual([]);
    });

    it('refuses a request id that is already pending, from either panel, and keeps the first', async () => {
      const { native, a, b } = await twoPanels();
      a.emitMessage({ kind: 'helper', message: { type: 'pick_folder', request_id: 'same' } });
      const sentBefore = native.posted.length;
      b.emitMessage({ kind: 'helper', message: { type: 'pick_folder', request_id: 'same' } });
      a.emitMessage({ kind: 'helper', message: { type: 'pick_folder', request_id: 'same' } });
      expect(native.posted).toHaveLength(sentBefore);
      expect(b.posted).toEqual([
        { kind: 'helper', message: expect.objectContaining({ type: 'error', code: 'pick_request_pending', request_id: 'same' }) },
      ]);
      expect(a.posted).toHaveLength(1);
      a.posted.length = 0;
      b.posted.length = 0;

      native.emitMessage(picked('same'));
      expect(a.posted).toEqual([{ kind: 'helper', message: picked('same') }]);
      expect(b.posted).toEqual([]);
      // The id is free again after the answer.
      b.emitMessage({ kind: 'helper', message: { type: 'pick_folder', request_id: 'same' } });
      expect(native.posted.at(-1)).toEqual({ type: 'pick_folder', request_id: 'same' });
    });

    it('forgets a panel\'s pending requests when it disconnects, and its answer reaches nobody', async () => {
      const { native, a, b } = await twoPanels();
      a.emitMessage({ kind: 'helper', message: { type: 'pick_folder', request_id: 'r1' } });
      a.emitDisconnect();
      native.emitMessage(picked('r1'));
      expect(b.posted).toEqual([]);
      // The id can be used again.
      b.emitMessage({ kind: 'helper', message: { type: 'pick_folder', request_id: 'r1' } });
      expect(native.posted.at(-1)).toEqual({ type: 'pick_folder', request_id: 'r1' });
      native.emitMessage(picked('r1'));
      expect(b.posted).toEqual([{ kind: 'helper', message: picked('r1') }]);
    });

    it('forgets pending requests when the helper goes away', async () => {
      const { native, a } = await twoPanels();
      a.emitMessage({ kind: 'helper', message: { type: 'pick_folder', request_id: 'r1' } });
      native.emitDisconnect();
      expect(a.posted.some((m) => (m as { kind: string }).kind === 'helper')).toBe(false);
      await vi.advanceTimersByTimeAsync(1100);
      nativePorts.at(-1)!.emitMessage(picked('r1'));
      expect(a.posted.some((m) => (m as { kind: string }).kind === 'helper')).toBe(false);
    });

    it('tells the panel when the helper is not connected, and does not keep the request', async () => {
      permissionGranted = true;
      const { host } = setup();
      const a = makePort('terminal');
      host.attachPanelPort(a as unknown as chrome.runtime.Port);
      a.posted.length = 0;
      a.emitMessage({ kind: 'helper', message: { type: 'pick_folder', request_id: 'r1' } });
      expect(a.posted).toEqual([
        { kind: 'helper', message: { type: 'error', code: 'NOT_CONNECTED', message: 'Native helper is not connected.', request_id: 'r1' } },
      ]);
      await host.connect();
      a.emitMessage({ kind: 'helper', message: { type: 'pick_folder', request_id: 'r1' } });
      expect(nativePorts[0].posted.at(-1)).toEqual({ type: 'pick_folder', request_id: 'r1' });
    });

    it('still broadcasts an error with no request id', async () => {
      const { native, a, b } = await twoPanels();
      native.emitMessage({ type: 'error', code: 'unknown_message', message: 'x' });
      expect(a.posted).toHaveLength(1);
      expect(b.posted).toHaveLength(1);
    });
  });

  it('sends replay chunks only to the panel that asked, until the last chunk; live output still goes to every panel', async () => {
    permissionGranted = true;
    const { host } = setup();
    await host.connect();
    const native = nativePorts[0];
    native.emitMessage({ type: 'started', session_id: 's1', workspace_id: 'w1', agent: 'claude' });
    const first = makePort('terminal');
    const second = makePort('terminal');
    host.attachPanelPort(first as unknown as chrome.runtime.Port);
    host.attachPanelPort(second as unknown as chrome.runtime.Port);
    first.posted.length = 0;
    second.posted.length = 0;

    second.emitMessage({ kind: 'helper', message: { type: 'replay', session_id: 's1' } });
    native.emitMessage({ type: 'replay', session_id: 's1', data: 'YQ==', seq: 0 });
    native.emitMessage({ type: 'event', session_id: 's1', event: 'pty_output', data: 'Yg==' });
    native.emitMessage({ type: 'replay', session_id: 's1', data: 'Yw==', seq: 1, done: true });
    native.emitMessage({ type: 'replay', session_id: 's1', data: 'ZA==', seq: 0, done: true });

    const replays = (port: FakePort) => port.posted.filter((m) => (m as { message?: { type: string } }).message?.type === 'replay');
    expect(replays(first)).toEqual([]);
    expect(replays(second)).toHaveLength(2);
    expect(first.posted.filter((m) => (m as { message?: { type: string } }).message?.type === 'event')).toHaveLength(1);
    expect(second.posted.filter((m) => (m as { message?: { type: string } }).message?.type === 'event')).toHaveLength(1);
  });

  it('drops the remaining replay chunks when the requesting panel disconnects', async () => {
    permissionGranted = true;
    const { host } = setup();
    await host.connect();
    const native = nativePorts[0];
    native.emitMessage({ type: 'started', session_id: 's1', workspace_id: 'w1', agent: 'claude' });
    const requester = makePort('terminal');
    const other = makePort('terminal');
    host.attachPanelPort(requester as unknown as chrome.runtime.Port);
    host.attachPanelPort(other as unknown as chrome.runtime.Port);
    requester.emitMessage({ kind: 'helper', message: { type: 'replay', session_id: 's1' } });
    requester.emitDisconnect();
    other.posted.length = 0;
    native.emitMessage({ type: 'replay', session_id: 's1', data: 'YQ==', seq: 0, done: true });
    expect(other.posted).toEqual([]);
  });

  it('saves the ended-session record when the CLI exits with no panel open, and only for the running session', async () => {
    permissionGranted = true;
    const { host } = setup();
    await host.connect();
    const native = nativePorts[0];
    native.emitMessage({ type: 'started', session_id: 's1', workspace_id: 'w1', agent: 'claude' });
    native.emitMessage({ type: 'exit', session_id: 's1', code: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(localStore['terminalEndedSession']).toMatchObject({ workspace_id: 'w1', agent: 'claude' });
    expect(Object.keys(localStore['terminalEndedSession'] as object).sort()).toEqual(['agent', 'ended_at', 'workspace_id']);

    delete localStore['terminalEndedSession'];
    native.emitMessage({ type: 'exit', session_id: 'unknown', code: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(localStore['terminalEndedSession']).toBeUndefined();
  });

  it('keeps the account a panel reports with its session, through a new hello, into the ended-session record', async () => {
    permissionGranted = true;
    const { host } = setup();
    await host.connect();
    const native = nativePorts[0];
    const panelPort = makePort('terminal');
    host.attachPanelPort(panelPort as unknown as chrome.runtime.Port);
    native.emitMessage({ type: 'started', session_id: 's1', workspace_id: 'w1', agent: 'codex' });
    panelPort.emitMessage({ kind: 'session_account', session_id: 's1', account_id: 'codex2' });
    // An unknown session, and an id that is not an account id, change nothing.
    panelPort.emitMessage({ kind: 'session_account', session_id: 'nope', account_id: 'codex2' });
    panelPort.emitMessage({ kind: 'session_account', session_id: 's1', account_id: '../x' });
    expect(host.getStatus().sessions).toEqual([expect.objectContaining({ session_id: 's1', account_id: 'codex2' })]);
    // A later hello (the helper does not know accounts) keeps it.
    const listed = { session_id: 's1', workspace_id: 'w1', agent: 'codex' };
    native.emitMessage({ type: 'hello', version: '0.1.3', os: 'darwin', agents: [], session: listed, sessions: [listed] });
    expect(host.getStatus().sessions?.[0]?.account_id).toBe('codex2');
    native.emitMessage({ type: 'exit', session_id: 's1', code: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(localStore['terminalEndedSession']).toMatchObject({ workspace_id: 'w1', agent: 'codex', account_id: 'codex2' });
  });

  it('validates messages in both directions and drops malformed helper payloads', async () => {
    permissionGranted = true;
    const { host } = setup();
    await host.connect();
    const native = nativePorts[0];
    const panelPort = makePort('terminal');
    host.attachPanelPort(panelPort as unknown as chrome.runtime.Port);
    panelPort.posted.length = 0;

    // Untrusted/malformed messages from helper are silently dropped
    native.emitMessage({ type: 'event', session_id: 's1', event: 'pty_output', data: '!!!not-base64!!!' });
    native.emitMessage({ type: 'evil_command', exec: 'rm -rf /' });
    expect(panelPort.posted).toEqual([]);

    // Valid panel -> helper message is forwarded; invalid outbound message is rejected
    panelPort.emitMessage({ kind: 'helper', message: { type: 'replay', session_id: 's1' } });
    panelPort.emitMessage({ kind: 'helper', message: { type: 'exec', command: 'whoami' } });
    expect(native.posted).toEqual([
      { type: 'hello', version: '0.1.3' },
      { type: 'replay', session_id: 's1' },
    ]);
  });

  it.each(['hello', 'started', 'disconnect'])('clears orphaned session data on %s after a worker restart', async event => {
    await setSessionValue('email', 'old@example.test');
    permissionGranted = true;
    const { host } = setup();
    await host.connect();
    const native = nativePorts[0];
    if (event === 'disconnect') native.emitDisconnect('Native host has exited.');
    else if (event === 'hello') native.emitMessage({ type: 'hello', version: '0.1.3', os: 'darwin', agents: [] });
    else native.emitMessage({ type: 'started', session_id: 'fresh', workspace_id: 'w1', agent: 'claude' });
    expect(await getSessionValue('email')).toBeUndefined();
  });

  it('keeps the live session on reconnect and duplicate starts but wipes it on a different start', async () => {
    await setSessionValue('email', 'live@example.test');
    permissionGranted = true;
    const { host } = setup();
    await host.connect();
    const session = { session_id: 'live', workspace_id: 'w1', agent: 'claude' };
    nativePorts[0].emitMessage({ type: 'hello', version: '0.1.3', os: 'darwin', agents: [], session });
    nativePorts[0].emitMessage({ type: 'started', ...session });
    expect(await getSessionValue('email')).toBe('live@example.test');
    nativePorts[0].emitMessage({ type: 'started', ...session, session_id: 'next' });
    // A start wipes nothing but what was left under its own id; values nobody owns stay until the last session ends.
    expect(await getSessionValue('email')).toBe('live@example.test');
  });

  describe('session values of several sessions', () => {
    const owned = (id: string, value: string) => setSessionValues([{ id, value, label: id, type: 'text', aiVisible: false, updatedAt: '2026-01-01T00:00:00Z' }], `owner-${id}`, () => {});

    it('keeps another session\'s values when a new session starts', async () => {
      permissionGranted = true;
      const { host } = setup();
      await host.connect();
      nativePorts[0].emitMessage({ type: 'started', session_id: 'owner-B', workspace_id: 'w1', agent: 'claude' });
      await owned('B', 'secret-b');
      nativePorts[0].emitMessage({ type: 'started', session_id: 'owner-C', workspace_id: 'w1', agent: 'claude' });
      await vi.runAllTimersAsync();
      expect(Object.keys(await listSessionValues())).toEqual(['B']);
    });

    it('clears only the ending session\'s values when it is not the latest', async () => {
      permissionGranted = true;
      const { host } = setup();
      await host.connect();
      nativePorts[0].emitMessage({ type: 'started', session_id: 'owner-B', workspace_id: 'w1', agent: 'claude' });
      nativePorts[0].emitMessage({ type: 'started', session_id: 'owner-C', workspace_id: 'w1', agent: 'claude' });
      await vi.runAllTimersAsync();
      await owned('B', 'secret-b');
      await owned('C', 'secret-c');
      nativePorts[0].emitMessage({ type: 'exit', session_id: 'owner-B', code: 0 });
      await vi.runAllTimersAsync();
      expect(Object.keys(await listSessionValues())).toEqual(['C']);
      nativePorts[0].emitMessage({ type: 'exit', session_id: 'owner-C', code: 0 });
      await vi.runAllTimersAsync();
      expect(await listSessionValues()).toEqual({});
    });
  });

  it('updates badge, notifies when closed on browser_waiting, and clears session values on exit', async () => {
    permissionGranted = true;
    const { badge, host } = setup();
    await host.connect();
    const native = nativePorts[0];

    // Session starts -> busy dot
    native.emitMessage({ type: 'started', session_id: 's1', workspace_id: 'w1', agent: 'claude' });
    await setSessionValue('email', 'user@example.com');
    await badge.flush();
    expect(badgeText).toBe(BADGE_TEXT.dot);
    expect(badgeColor).toBe(BADGE_COLORS.busy);

    // Idle after 30s -> gray dot
    native.emitMessage({ type: 'activity', session_id: 's1', state: 'idle' });
    await badge.flush();
    expect(badgeText).toBe(BADGE_TEXT.dot);
    expect(badgeColor).toBe(BADGE_COLORS.idle);

    // Panel closed + browser_waiting -> badge "!" + notification
    native.emitMessage({ type: 'browser_waiting', session_id: 's1', request_id: 'req-1', tool: 'click' });
    await badge.flush();
    expect(badgeText).toBe('!');
    expect(badgeColor).toBe(BADGE_COLORS.waiting);
    expect(notificationsCreated.size).toBe(1);

    // browser_resumed -> notification cleared, badge returns to idle gray dot
    native.emitMessage({ type: 'browser_resumed', session_id: 's1', request_id: 'req-1' });
    await badge.flush();
    expect(badgeText).toBe(BADGE_TEXT.dot);
    expect(badgeColor).toBe(BADGE_COLORS.idle);
    expect(notificationsCreated.size).toBe(0);

    // Session values still present while running
    expect(SESSION_VALUES_KEY in sessionStore).toBe(true);

    // Exit -> badge cleared and session values wiped
    native.emitMessage({ type: 'exit', session_id: 's1', code: 0 });
    await badge.flush();
    await vi.runAllTimersAsync();
    expect(badgeText).toBe('');
    expect(SESSION_VALUES_KEY in sessionStore).toBe(false);
  });

  it('reconnects with exponential backoff on unexpected disconnect, and stops if host is not installed', async () => {
    permissionGranted = true;
    const { host } = setup();
    await host.connect();
    expect(nativePorts).toHaveLength(1);

    nativePorts[0].emitMessage({ type: 'started', session_id: 's1', workspace_id: 'w1', agent: 'claude' });
    await setSessionValue('phone', 'test-mobile');
    // Unexpected crash -> schedules reconnect after 1000ms
    nativePorts[0].emitDisconnect('Native host has exited.');
    expect(host.getStatus().state).toBe('connecting');

    await vi.advanceTimersByTimeAsync(999);
    expect(await getSessionValue('phone')).toBeUndefined();
    expect(connectNative).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(connectNative).toHaveBeenCalledTimes(2);
    expect(host.getStatus().state).toBe('connected');

    // Host not installed error -> marks not_installed and does NOT spin reconnect loop
    nativePorts[1].emitDisconnect('Specified native messaging host not found.');
    expect(host.getStatus().state).toBe('not_installed');

    await vi.advanceTimersByTimeAsync(60_000);
    expect(connectNative).toHaveBeenCalledTimes(2);
  });

  it('backs off exponentially and stops after maxReconnectAttempts if host keeps crashing before responding', async () => {
    permissionGranted = true;
    const badge = new BadgeController();
    const notifications = new NotificationController({ isPanelOpen: () => false });
    const host = new NativeHostManager({
      badge,
      notifications,
      baseReconnectMs: 1000,
      maxReconnectMs: 10_000,
      maxReconnectAttempts: 3,
    });

    await host.connect();
    expect(connectNative).toHaveBeenCalledTimes(1);

    // Crash #1 -> waits 1000ms
    nativePorts[0].emitDisconnect('Native host has exited.');
    await vi.advanceTimersByTimeAsync(1000);
    expect(connectNative).toHaveBeenCalledTimes(2);

    // Crash #2 (without hello) -> waits 2000ms
    nativePorts[1].emitDisconnect('Native host has exited.');
    await vi.advanceTimersByTimeAsync(1999);
    expect(connectNative).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(connectNative).toHaveBeenCalledTimes(3);

    // Crash #3 -> waits 4000ms
    nativePorts[2].emitDisconnect('Native host has exited.');
    await vi.advanceTimersByTimeAsync(4000);
    expect(connectNative).toHaveBeenCalledTimes(4);

    // Crash #4 -> cap reached, stays disconnected
    nativePorts[3].emitDisconnect('Native host has exited.');
    expect(host.getStatus().state).toBe('disconnected');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connectNative).toHaveBeenCalledTimes(4);
  });

  it('keeps the last task title for the running session so a reopened panel shows it', async () => {
    permissionGranted = true;
    const { host } = setup();
    await host.connect();
    const native = nativePorts[0];
    native.emitMessage({ type: 'started', session_id: 's1', workspace_id: 'w1', agent: 'claude' });
    native.emitMessage({ type: 'task_changed', session_id: 's1', task_id: 't1', title: '전입신고', status: 'running' });
    // A change that names another session must not overwrite it.
    native.emitMessage({ type: 'task_changed', session_id: 'other', task_id: 't9', title: 'x', status: 'running' });

    const panel = makePort('terminal');
    host.attachPanelPort(panel as unknown as chrome.runtime.Port);
    expect(panel.posted[0]).toMatchObject({
      kind: 'status',
      session: { session_id: 's1', task_id: 't1', task_title: '전입신고', task_status: 'running' },
    });

    native.emitMessage({ type: 'started', session_id: 's2', workspace_id: 'w1', agent: 'claude' });
    expect(host.getStatus().session?.task_title).toBeUndefined();
  });

  it('tracks every running session and keeps the latest as the current one', async () => {
    permissionGranted = true;
    const { badge, host } = setup();
    await host.connect();
    const native = nativePorts[0];
    native.emitMessage({
      type: 'hello', version: '0.1.3', os: 'darwin', agents: [],
      session: { session_id: 's2', workspace_id: 'w1', agent: 'codex', activity: 'busy' },
      sessions: [
        { session_id: 's1', workspace_id: 'w1', agent: 'claude', activity: 'idle' },
        { session_id: 's2', workspace_id: 'w1', agent: 'codex', activity: 'busy' },
      ],
    });
    expect(host.getStatus().session?.session_id).toBe('s2');
    expect(host.getStatus().sessions.map((s) => s.session_id)).toEqual(['s1', 's2']);

    native.emitMessage({ type: 'started', session_id: 's3', workspace_id: 'w2', agent: 'claude' });
    native.emitMessage({ type: 'task_changed', session_id: 's1', task_id: 't1', title: 'A', status: 'running' });
    expect(host.getStatus().session?.session_id).toBe('s3');
    expect(host.getStatus().sessions.map((s) => s.session_id)).toEqual(['s1', 's2', 's3']);
    expect(host.getStatus().sessions[0].task_title).toBe('A');

    const panel = makePort('terminal');
    host.attachPanelPort(panel as unknown as chrome.runtime.Port);
    expect(panel.posted[0]).toMatchObject({ kind: 'status', session: { session_id: 's3' } });
    expect((panel.posted[0] as { sessions: unknown[] }).sessions).toHaveLength(3);

    // An older session ends: the current one and the badge stay.
    panel.posted.length = 0;
    native.emitMessage({ type: 'exit', session_id: 's1', code: 0 });
    await badge.flush();
    expect(host.getStatus().session?.session_id).toBe('s3');
    expect(host.getStatus().sessions.map((s) => s.session_id)).toEqual(['s2', 's3']);
    expect(badgeText).toBe(BADGE_TEXT.dot);
    expect(panel.posted).toContainEqual({ kind: 'helper', message: { type: 'exit', session_id: 's1', code: 0 } });

    // The current one ends: no current session, the other keeps the badge busy.
    native.emitMessage({ type: 'exit', session_id: 's3', code: 0 });
    await badge.flush();
    expect(host.getStatus().session).toBeNull();
    expect(host.getStatus().sessions.map((s) => s.session_id)).toEqual(['s2']);
    expect(badgeColor).toBe(BADGE_COLORS.busy);

    native.emitMessage({ type: 'activity', session_id: 's2', state: 'idle' });
    await badge.flush();
    expect(badgeColor).toBe(BADGE_COLORS.idle);
    native.emitMessage({ type: 'exit', session_id: 's2', code: 0 });
    await badge.flush();
    expect(badgeText).toBe('');
    expect(host.getStatus().sessions).toEqual([]);
  });

  it('keeps waiting state per session: one exit clears only its own waits', async () => {
    permissionGranted = true;
    const { badge, host } = setup();
    await host.connect();
    const native = nativePorts[0];
    native.emitMessage({ type: 'started', session_id: 's1', workspace_id: 'w1', agent: 'claude' });
    native.emitMessage({ type: 'started', session_id: 's2', workspace_id: 'w1', agent: 'codex' });
    native.emitMessage({ type: 'browser_waiting', session_id: 's1', request_id: 'r1', tool: 'click' });
    native.emitMessage({ type: 'task_changed', session_id: 's1', task_id: 't1', title: 'A', status: 'waiting_approval' });
    native.emitMessage({ type: 'browser_waiting', session_id: 's2', request_id: 'r2', tool: 'click' });
    await vi.runAllTimersAsync();
    await badge.flush();
    expect(badgeText).toBe('!');
    expect(notificationsCreated.size).toBe(3);

    // s2 is the current session; s1 ending clears r1 and t1 only.
    native.emitMessage({ type: 'exit', session_id: 's1', code: 0 });
    await vi.runAllTimersAsync();
    await badge.flush();
    expect(badge.getState().browserWaitingIds).toEqual(new Set(['r2']));
    expect(badge.getState().taskWaiting).toBe(false);
    expect(badgeText).toBe('!');
    expect([...notificationsCreated.keys()]).toEqual([expect.stringContaining('r2')]);

    native.emitMessage({ type: 'started', session_id: 's3', workspace_id: 'w1', agent: 'claude' });
    native.emitMessage({ type: 'task_changed', session_id: 's3', task_id: 't3', title: 'C', status: 'waiting_user_input' });
    // The current session (s3) ends: s2's browser wait stays.
    native.emitMessage({ type: 'exit', session_id: 's3', code: 0 });
    await vi.runAllTimersAsync();
    await badge.flush();
    expect(badge.getState().browserWaitingIds).toEqual(new Set(['r2']));
    expect(badge.getState().taskWaiting).toBe(false);
    expect([...notificationsCreated.keys()]).toEqual([expect.stringContaining('r2')]);

    native.emitMessage({ type: 'browser_resumed', session_id: 's2', request_id: 'r2' });
    await badge.flush();
    expect(badgeText).toBe(BADGE_TEXT.dot);
    expect(badgeColor).toBe(BADGE_COLORS.busy);
    native.emitMessage({ type: 'exit', session_id: 's2', code: 0 });
    await badge.flush();
    expect(badgeText).toBe('');
  });

  it('treats an older hello without sessions as a list of its one session', async () => {
    permissionGranted = true;
    const { host } = setup();
    await host.connect();
    nativePorts[0].emitMessage({
      type: 'hello', version: '0.1.3', os: 'darwin', agents: [],
      session: { session_id: 's1', workspace_id: 'w1', agent: 'claude', activity: 'idle' },
    });
    expect(host.getStatus().session?.session_id).toBe('s1');
    expect(host.getStatus().sessions.map((s) => s.session_id)).toEqual(['s1']);
    nativePorts[0].emitMessage({ type: 'hello', version: '0.1.3', os: 'darwin', agents: [], session: null });
    expect(host.getStatus().sessions).toEqual([]);
  });

  it('retains session values across panel close and reopen, then clears them on session exit', async () => {
    permissionGranted = true;
    const { host } = setup();
    await host.connect();
    const native = nativePorts[0];

    const panel1 = makePort('terminal');
    host.attachPanelPort(panel1 as unknown as chrome.runtime.Port);
    native.emitMessage({ type: 'started', session_id: 's-keep', workspace_id: 'w1', agent: 'claude' });
    await setSessionValue('phone', '010-1234-5678', { label: 'Mobile', type: 'phone' });

    // Close panel -> native port stays up and session values survive.
    panel1.emitDisconnect();
    expect(native.disconnected).toBe(false);
    await expect(getSessionValue('phone')).resolves.toBe('010-1234-5678');

    // Reopen panel -> session values are still intact.
    const panel2 = makePort('terminal');
    host.attachPanelPort(panel2 as unknown as chrome.runtime.Port);
    await expect(getSessionValue('phone')).resolves.toBe('010-1234-5678');

    // Session ends -> session values are cleared.
    native.emitMessage({ type: 'exit', session_id: 's-keep', code: 0 });
    await vi.runAllTimersAsync();
    await expect(getSessionValue('phone')).resolves.toBeUndefined();
  });

  it('handles synchronous connectNative failure right after revocation without leaving a broken state', async () => {
    permissionGranted = true;
    const { host } = setup();
    connectNative.mockImplementationOnce(() => {
      throw new Error('Missing nativeMessaging permission');
    });
    await expect(host.connect()).resolves.toBe(false);
    expect(host.getStatus().state).toBe('disconnected');
    expect(host.getStatus().error).toContain('nativeMessaging');
  });
  describe('attach_image and limits', () => {
    async function twoPanels() {
      permissionGranted = true;
      const { host } = setup();
      await host.connect();
      const native = nativePorts[0];
      const a = makePort('terminal');
      const b = makePort('terminal');
      host.attachPanelPort(a as unknown as chrome.runtime.Port);
      host.attachPanelPort(b as unknown as chrome.runtime.Port);
      a.posted.length = 0;
      b.posted.length = 0;
      return { host, native, a, b };
    }
    const attach = (id: string) => ({ type: 'attach_image', session_id: 's1', request_id: id, mime: 'image/png', data_base64: 'iVBORw==' });
    const attached = (id: string) => ({ type: 'image_attached', request_id: id, path: '/private/var/t/photo-1.png' });

    it('sends the photo on and the path only to the panel that asked', async () => {
      const { native, a, b } = await twoPanels();
      a.emitMessage({ kind: 'helper', message: { ...attach('r1'), extra: 1 } });
      expect(native.posted.at(-1)).toEqual(attach('r1'));
      native.emitMessage(attached('r1'));
      expect(a.posted).toEqual([{ kind: 'helper', message: attached('r1') }]);
      expect(b.posted).toEqual([]);
      // Answered once: a repeat reaches nobody.
      native.emitMessage(attached('r1'));
      native.emitMessage(attached('nobody'));
      expect(a.posted).toHaveLength(1);
      expect(b.posted).toEqual([]);
    });

    it('sends an error answer only to the panel that asked', async () => {
      const { native, a, b } = await twoPanels();
      b.emitMessage({ kind: 'helper', message: attach('r2') });
      native.emitMessage({ type: 'error', code: 'too_many_files', message: 'x', request_id: 'r2', reason: '사진은 4장까지' });
      expect(b.posted).toEqual([
        { kind: 'helper', message: { type: 'error', code: 'too_many_files', message: 'x', request_id: 'r2', reason: '사진은 4장까지' } },
      ]);
      expect(a.posted).toEqual([]);
    });

    it('keeps photo and folder answers apart and refuses an id pending in either', async () => {
      const { native, a, b } = await twoPanels();
      a.emitMessage({ kind: 'helper', message: { type: 'pick_folder', request_id: 'same' } });
      const sent = native.posted.length;
      b.emitMessage({ kind: 'helper', message: attach('same') });
      expect(native.posted).toHaveLength(sent);
      expect(b.posted).toEqual([
        { kind: 'helper', message: expect.objectContaining({ type: 'error', code: 'attach_request_pending', request_id: 'same' }) },
      ]);
      b.posted.length = 0;
      b.emitMessage({ kind: 'helper', message: attach('img') });
      a.emitMessage({ kind: 'helper', message: attach('img') });
      expect(a.posted).toEqual([
        { kind: 'helper', message: expect.objectContaining({ type: 'error', code: 'attach_request_pending', request_id: 'img' }) },
      ]);
      a.posted.length = 0;
      a.emitMessage({ kind: 'helper', message: { type: 'pick_folder', request_id: 'img' } });
      expect(a.posted).toEqual([
        { kind: 'helper', message: expect.objectContaining({ type: 'error', code: 'pick_request_pending', request_id: 'img' }) },
      ]);
      a.posted.length = 0;
      // Each answer finds its own request.
      native.emitMessage({ type: 'folder_pick_cancelled', request_id: 'same' });
      native.emitMessage(attached('img'));
      expect(a.posted).toEqual([{ kind: 'helper', message: { type: 'folder_pick_cancelled', request_id: 'same' } }]);
      expect(b.posted).toEqual([{ kind: 'helper', message: attached('img') }]);
    });

    it('forgets a panel\'s pending photo when it disconnects, and the helper going away', async () => {
      const { native, a, b } = await twoPanels();
      a.emitMessage({ kind: 'helper', message: attach('r1') });
      a.emitDisconnect();
      native.emitMessage(attached('r1'));
      expect(b.posted).toEqual([]);
      b.emitMessage({ kind: 'helper', message: attach('r2') });
      native.emitDisconnect();
      await vi.advanceTimersByTimeAsync(1100);
      nativePorts.at(-1)!.emitMessage(attached('r2'));
      expect(b.posted.some((m) => (m as { type?: string }).type === 'image_attached')).toBe(false);
      expect(JSON.stringify(b.posted)).not.toContain('photo-1.png');
    });

    it('tells the panel when the helper is not connected', async () => {
      permissionGranted = true;
      const { host } = setup();
      const a = makePort('terminal');
      host.attachPanelPort(a as unknown as chrome.runtime.Port);
      a.posted.length = 0;
      a.emitMessage({ kind: 'helper', message: attach('r1') });
      expect(a.posted).toEqual([
        { kind: 'helper', message: { type: 'error', code: 'NOT_CONNECTED', message: 'Native helper is not connected.', request_id: 'r1' } },
      ]);
    });

    it('answers remove_image only to the panel that asked, for success and for failure', async () => {
      const { native, a, b } = await twoPanels();
      const remove = (id: string) => ({ type: 'remove_image', session_id: 's1', request_id: id, path: '/private/var/t/photo-1.png' });
      a.emitMessage({ kind: 'helper', message: remove('rm1') });
      b.emitMessage({ kind: 'helper', message: remove('rm2') });
      native.emitMessage({ type: 'image_removed', request_id: 'rm1' });
      native.emitMessage({ type: 'error', code: 'outside_folder', message: 'x', request_id: 'rm2', session_id: 's1' });
      expect(a.posted).toEqual([{ kind: 'helper', message: { type: 'image_removed', request_id: 'rm1' } }]);
      expect(b.posted).toEqual([
        { kind: 'helper', message: { type: 'error', code: 'outside_folder', message: 'x', request_id: 'rm2', session_id: 's1' } },
      ]);
    });

    describe('limits cache', () => {
      const limits = (id: string, pct = 12) => ({ type: 'limits', session_id: id, windows: [{ window: '5h', used_percent: pct }] });
      const started = (id: string) => ({ type: 'started', session_id: id, workspace_id: 'w1', agent: 'codex' });
      const helperMessages = (port: ReturnType<typeof makePort>) =>
        port.posted.filter((m) => (m as { kind: string }).kind === 'helper').map((m) => (m as { message: unknown }).message);

      it('sends the last limits of each running session to a panel opened later', async () => {
        const { host, native } = await twoPanels();
        native.emitMessage(started('s1'));
        native.emitMessage(started('s2'));
        native.emitMessage(limits('s1', 10));
        native.emitMessage(limits('s1', 20));
        native.emitMessage(limits('s2', 30));
        const late = makePort('terminal');
        host.attachPanelPort(late as unknown as chrome.runtime.Port);
        expect(helperMessages(late)).toEqual([limits('s1', 20), limits('s2', 30)]);
      });

      it('forgets a session\'s limits when it exits', async () => {
        const { host, native } = await twoPanels();
        native.emitMessage(started('s1'));
        native.emitMessage(started('s2'));
        native.emitMessage(limits('s1'));
        native.emitMessage(limits('s2'));
        native.emitMessage({ type: 'exit', session_id: 's1', code: 0 });
        const late = makePort('terminal');
        host.attachPanelPort(late as unknown as chrome.runtime.Port);
        expect(helperMessages(late)).toEqual([limits('s2')]);
      });

      it('keeps no limits for a session that is not running, and drops them when a hello omits the session', async () => {
        const { host, native } = await twoPanels();
        native.emitMessage(limits('ghost'));
        native.emitMessage(started('s1'));
        native.emitMessage(limits('s1'));
        const first = makePort('terminal');
        host.attachPanelPort(first as unknown as chrome.runtime.Port);
        expect(helperMessages(first)).toEqual([limits('s1')]);
        native.emitMessage({ type: 'hello', version: '0.1.3', os: 'darwin', agents: [], sessions: [] });
        const second = makePort('terminal');
        host.attachPanelPort(second as unknown as chrome.runtime.Port);
        expect(helperMessages(second)).toEqual([]);
      });

      it('forgets every limit when the helper goes away', async () => {
        const { host, native } = await twoPanels();
        native.emitMessage(started('s1'));
        native.emitMessage(limits('s1'));
        native.emitDisconnect();
        const late = makePort('terminal');
        host.attachPanelPort(late as unknown as chrome.runtime.Port);
        expect(helperMessages(late)).toEqual([]);
      });
    });

    it('sends remove_image on and broadcasts limits to every panel', async () => {
      const { native, a, b } = await twoPanels();
      a.emitMessage({ kind: 'helper', message: { type: 'remove_image', session_id: 's1', request_id: 'rm1', path: '/private/var/t/photo-1.png', extra: 1 } });
      expect(native.posted.at(-1)).toEqual({ type: 'remove_image', session_id: 's1', request_id: 'rm1', path: '/private/var/t/photo-1.png' });
      const limits = { type: 'limits', session_id: 's1', windows: [{ window: '5h', used_percent: 12, resets_at_ms: 1797522692000 }] };
      native.emitMessage({ ...limits, extra: 1 });
      expect(a.posted).toEqual([{ kind: 'helper', message: limits }]);
      expect(b.posted).toEqual([{ kind: 'helper', message: limits }]);
    });
  });
});
