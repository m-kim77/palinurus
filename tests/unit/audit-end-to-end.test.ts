import { beforeEach, describe, expect, it, vi } from 'vitest';

type Listener<A extends unknown[]> = (...args: A) => void;

interface FakePort {
  name: string;
  posted: unknown[];
  postMessage: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  onMessage: { addListener: (fn: Listener<[unknown]>) => void; removeListener: (fn: Listener<[unknown]>) => void };
  onDisconnect: { addListener: (fn: Listener<[]>) => void; removeListener: (fn: Listener<[]>) => void };
  emitMessage: (msg: unknown) => void;
  emitDisconnect: () => void;
}

function makePort(name: string, onPost: (msg: unknown) => void = () => {}): FakePort {
  const msgListeners = new Set<Listener<[unknown]>>();
  const discListeners = new Set<Listener<[]>>();
  const posted: unknown[] = [];
  return {
    name,
    posted,
    postMessage: vi.fn((msg: unknown) => {
      posted.push(structuredClone(msg));
      onPost(structuredClone(msg));
    }),
    disconnect: vi.fn(),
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
    emitDisconnect: () => {
      for (const fn of discListeners) fn();
    },
  };
}

const localStore: Record<string, unknown> = {};
let nativePorts: FakePort[] = [];
const connectNative = vi.fn((host: string) => {
  const port = makePort(host);
  nativePorts.push(port);
  return port;
});

vi.stubGlobal('chrome', {
  runtime: {
    lastError: undefined,
    getManifest: () => ({ version: '0.1.3' }),
    getURL: (p: string) => `chrome-extension://ext/${p}`,
    connectNative,
  },
  permissions: { contains: vi.fn(async () => true) },
  action: { setBadgeText: vi.fn(async () => {}), setBadgeBackgroundColor: vi.fn(async () => {}) },
  notifications: { create: vi.fn(async (id: string) => id), clear: vi.fn(async () => true) },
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
      get: vi.fn(async () => ({})),
      set: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
    },
  },
});

const { BadgeController } = await import('../../src/lib/badge');
const { NotificationController } = await import('../../src/lib/native/notifications');
const { NativeHostManager } = await import('../../src/lib/native/host');
const { AUDIT_QUEUE_KEY } = await import('../../src/lib/native/audit-queue');
const { TerminalClient } = await import('../../src/sidepanel/terminal');

const RISKY = {
  type: 'audit' as const,
  action: 'risky_action',
  details: { decision: 'approved', kind: 'click', client: 'claude-code', site: 'https://shop.example', rule: 'pay' },
};

const auditMessages = (port: FakePort) => port.posted.filter((m) => (m as { type?: string }).type === 'audit');

describe('audit event from the panel to the native helper (production path)', () => {
  beforeEach(() => {
    for (const k of Object.keys(localStore)) delete localStore[k];
    nativePorts = [];
    connectNative.mockClear();
  });

  it('queues while the helper is away, delivers once on connect, and never resends on reconnect', async () => {
    // Service worker side: real manager; the panel's port is wired straight into attachPanelPort.
    const badge = new BadgeController();
    let host!: InstanceType<typeof NativeHostManager>;
    const notifications = new NotificationController({ isPanelOpen: () => host.hasPanelPorts() });
    host = new NativeHostManager({ badge, notifications });

    const swSide = makePort('terminal');
    const panelSide = makePort('terminal', (msg) => swSide.emitMessage(msg));
    host.attachPanelPort(swSide as unknown as chrome.runtime.Port);

    // Panel side: real TerminalClient on the other end of the port.
    const client = new TerminalClient({
      connectPort: () => panelSide as unknown as chrome.runtime.Port,
      hasPermission: async () => true,
    });
    client.attach();

    // Helper disconnected: audit is stored, nothing reaches a native port.
    client.audit(RISKY);
    await vi.waitFor(() => {
      const queue = localStore[AUDIT_QUEUE_KEY] as Array<Record<string, unknown>>;
      expect(queue).toHaveLength(1);
      expect(queue[0]).toMatchObject({ type: 'audit', action: 'risky_action', details: RISKY.details });
      expect(typeof queue[0].at).toBe('string');
    });
    expect(connectNative).not.toHaveBeenCalled();

    // Helper connects: exactly one audit message with the expected details.
    await expect(host.connect()).resolves.toBe(true);
    await vi.waitFor(() => expect(auditMessages(nativePorts[0])).toHaveLength(1));
    expect(auditMessages(nativePorts[0])[0]).toMatchObject({
      type: 'audit',
      action: 'risky_action',
      details: RISKY.details,
    });
    expect(localStore[AUDIT_QUEUE_KEY]).toBeUndefined();

    // Disconnect and reconnect: the delivered event is not sent again.
    await host.disconnect();
    await expect(host.connect()).resolves.toBe(true);
    expect(nativePorts).toHaveLength(2);
    await new Promise((r) => setTimeout(r, 20));
    expect(auditMessages(nativePorts[1])).toHaveLength(0);
    expect(auditMessages(nativePorts[0])).toHaveLength(1);
  });
});
