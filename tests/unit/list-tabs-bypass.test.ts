import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeProof, PROTOCOL_VERSION, randomHex } from '../../mcp-bridge/src/protocol';
import { BridgeLink } from '../../src/lib/bridge/link';
import { setLang } from '../../src/lib/i18n';

setLang('en');
const open = new Map<number, { id: number; title: string; url: string }>();
let slowIds = new Set<number>();
const removed: number[] = [];
const scripts = vi.fn();
vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, sendCommand: async () => ({}) },
  tabs: {
    onCreated: { addListener: () => {} },
    onActivated: { addListener: () => {} },
    onUpdated: { addListener: () => {}, removeListener: () => {} },
    onRemoved: { addListener: () => {}, removeListener: () => {} },
    onReplaced: { addListener: () => {}, removeListener: () => {} },
    get: (id: number) => (slowIds.has(id) ? new Promise(() => {}) : open.has(id) ? Promise.resolve({ ...open.get(id) }) : Promise.reject(new Error('no tab'))),
    remove: async (id: number) => removed.push(id),
  },
  scripting: { executeScript: scripts },
});

const { isDirectCall } = await import('../../src/lib/bridge/delegate');
const { listTabsOutput } = await import('../../src/sidepanel/bridge-list-tabs');

class FakeWebSocket {
  static OPEN = 1;
  static last: FakeWebSocket | null = null;
  readyState = 1;
  sent: Record<string, unknown>[] = [];
  onmessage: ((ev: { data: string }) => void | Promise<void>) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  constructor(public readonly url: string) {
    FakeWebSocket.last = this;
  }
  send(raw: string) {
    this.sent.push(JSON.parse(raw));
  }
  close() {}
  async deliver(msg: Record<string, unknown>) {
    await this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

const mask = { rawSites: [] };

describe('list_tabs beside the action queue (workspaces §5.3)', () => {
  const origWS = globalThis.WebSocket;
  afterEach(() => {
    vi.stubGlobal('WebSocket', origWS);
    open.clear();
    slowIds = new Set();
    removed.length = 0;
    scripts.mockClear();
  });

  it('is a direct call; clicks, typing and switch_tab are not', () => {
    expect(isDirectCall('list_tabs')).toBe(true);
    expect(isDirectCall('get_delegate_result')).toBe(true);
    for (const name of ['click', 'type', 'switch_tab', 'open_tab', 'get_page']) expect(isDirectCall(name)).toBe(false);
  });

  it('is answered at once while an earlier action of the same session is stuck', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const token = randomHex(32);
    const order: string[] = [];
    const link = new BridgeLink({
      port: 1,
      token,
      onStatus: () => {},
      direct: (c) => isDirectCall(c.name),
      run: (call) => {
        order.push(call.name);
        return call.name === 'click' ? new Promise(() => {}) : Promise.resolve({ text: 'T1 "A"' });
      },
    });
    link.start();
    const ws = FakeWebSocket.last!;
    const hubNonce = randomHex();
    await ws.deliver({ type: 'hello', v: PROTOCOL_VERSION, nonce: hubNonce });
    const auth = ws.sent.find((m) => m.type === 'auth')!;
    await ws.deliver({ type: 'ready', proof: await makeProof(token, 'hub', hubNonce, auth.nonce as string) });
    await ws.deliver({ type: 'call', id: 'a', name: 'click', args: {}, session: 's1' });
    await ws.deliver({ type: 'call', id: 'b', name: 'switch_tab', args: {}, session: 's1' });
    await ws.deliver({ type: 'call', id: 'c', name: 'list_tabs', args: {}, session: 's1' });
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual(['click', 'list_tabs']);
    expect(ws.sent.find((m) => m.type === 'result' && m.id === 'c')).toMatchObject({ text: 'T1 "A"' });
    expect(ws.sent.some((m) => m.type === 'result' && m.id === 'b')).toBe(false);
  });

  it('lists only the given tabs and reports an empty list when none is assigned', async () => {
    expect((await listTabsOutput({ ids: [], aliases: new Map(), mask })).text).toMatch(/no tabs yet/);
    open.set(5, { id: 5, title: 'Shop', url: 'https://shop.example/' });
    const r = await listTabsOutput({ ids: [5], aliases: new Map([[5, 2]]), mask });
    expect(r.text).toContain('T2 "Shop"');
    expect(r.text).toContain('(current)');
  });

  it('does not prune a closed tab, close anything or run a page script', async () => {
    open.set(5, { id: 5, title: 'Shop', url: 'https://shop.example/' });
    const r = await listTabsOutput({ ids: [5, 6], aliases: new Map([[5, 1], [6, 2]]), mask });
    expect(r.text).toContain('T2 (closed)');
    expect(removed).toEqual([]);
    expect(scripts).not.toHaveBeenCalled();
  });

  it('returns what is known when a lookup is slow and marks the others as checking', async () => {
    vi.useFakeTimers();
    open.set(5, { id: 5, title: 'Shop', url: 'https://shop.example/' });
    slowIds = new Set([6]);
    const p = listTabsOutput({ ids: [5, 6], aliases: new Map([[5, 1], [6, 2]]), mask, timeoutMs: 500 });
    await vi.advanceTimersByTimeAsync(501);
    const r = await p;
    vi.useRealTimers();
    expect(r.text).toContain('T1 "Shop"');
    expect(r.text).toContain('T2 (checking)');
  });

  it('masks addresses under the policy of their site like the queued list', async () => {
    open.set(5, { id: 5, title: 'Shop', url: 'https://shop.example/pay?token=SECRET123' });
    const r = await listTabsOutput({ ids: [5], aliases: new Map([[5, 1]]), mask: { rawSites: [], mask: (s: string) => s.replace('SECRET123', '***') } });
    expect(r.text).not.toContain('SECRET123');
  });
});
