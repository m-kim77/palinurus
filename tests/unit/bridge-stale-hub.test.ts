import { afterEach, describe, expect, it, vi } from 'vitest';
import { BRIDGE_BUILD, HUB_CAPS, hubInfoOf, hubIsOlderThan, hubIsStale, makeProof, MIN_HUB_BUILD, PROTOCOL_VERSION, randomHex } from '../../mcp-bridge/src/protocol';
import { BridgeLink, type LinkStatus } from '../../src/lib/bridge/link';
import { staleHubNotice, staleHubToolError } from '../../src/lib/bridge/stale-hub';
import { setLang } from '../../src/lib/i18n';
import { statusText } from '../../src/sidepanel/components/Bridge';

class FakeWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static last: FakeWebSocket | null = null;
  readyState = FakeWebSocket.OPEN;
  sent: Record<string, unknown>[] = [];
  onmessage: ((ev: { data: string }) => void | Promise<void>) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  constructor(public readonly url: string) {
    FakeWebSocket.last = this;
  }
  send(raw: string) {
    this.sent.push(JSON.parse(raw));
  }
  close(code = 1000) {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code });
  }
  async deliver(msg: Record<string, unknown>) {
    await this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

/** Connects a link to a fake hub whose `hello` carries `extra` (nothing, for a hub from before the change). */
async function connect(extra: Record<string, unknown>) {
  const token = randomHex(32);
  const statuses: LinkStatus[] = [];
  const link = new BridgeLink({ port: 18741, token, onStatus: (s) => statuses.push(s), run: async () => ({ text: 'ok' }) });
  link.start();
  const ws = FakeWebSocket.last!;
  const nonce = randomHex();
  await ws.deliver({ type: 'hello', v: PROTOCOL_VERSION, nonce, ...extra });
  const auth = ws.sent.find((m) => m.type === 'auth')!;
  await ws.deliver({ type: 'ready', proof: await makeProof(token, 'hub', nonce, auth.nonce as string) });
  return { link, ws, statuses };
}

describe('stale hub detection', () => {
  const origWS = globalThis.WebSocket;
  afterEach(() => {
    vi.stubGlobal('WebSocket', origWS);
    FakeWebSocket.last = null;
    setLang('auto');
  });

  it('reads caps, build and pid from hello and ignores malformed values', () => {
    expect(hubInfoOf({ caps: ['lane-proof', 7], build: 3, pid: 42 })).toEqual({ caps: ['lane-proof'], build: 3, pid: 42 });
    expect(hubInfoOf({ caps: 'x', build: '1', pid: -5 })).toEqual({ caps: [], build: undefined, pid: undefined });
  });

  it('flags a hello without caps (an old hub) as stale, and a current hub as fine', () => {
    expect(hubIsStale(hubInfoOf({}))).toBe(true);
    expect(hubIsStale(hubInfoOf({ caps: ['handover'], build: BRIDGE_BUILD }))).toBe(true);
    expect(hubIsStale(hubInfoOf({ caps: [...HUB_CAPS], build: BRIDGE_BUILD }))).toBe(false);
    expect(hubIsStale(hubInfoOf({ caps: [...HUB_CAPS], build: MIN_HUB_BUILD }), MIN_HUB_BUILD + 1)).toBe(true);
  });

  it('a hub that does not say its build is older than any build', () => {
    expect(hubIsOlderThan(hubInfoOf({}), 1)).toBe(true);
    expect(hubIsOlderThan(hubInfoOf({ build: 2 }), 2)).toBe(false);
  });

  it('the link reports a stale hub in its status and getter, and clears it when the socket closes', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const { link, ws, statuses } = await connect({});
    expect(statuses.at(-1)).toEqual({ state: 'connected', staleHub: { pid: undefined } });
    expect(link.staleHub).toEqual({ pid: undefined });
    ws.close(1006);
    expect(link.staleHub).toBeNull();
    link.stop();
  });

  it('the link reports no stale hub for a current one, and keeps the pid for a stale one that says it', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const fresh = await connect({ caps: [...HUB_CAPS], build: BRIDGE_BUILD, pid: 10 });
    expect(fresh.statuses.at(-1)).toEqual({ state: 'connected' });
    expect(fresh.link.staleHub).toBeNull();
    fresh.link.stop();
    const old = await connect({ caps: ['handover'], build: 0, pid: 77 });
    expect(old.link.staleHub).toEqual({ pid: 77 });
    old.link.stop();
  });

  it('the settings status shows the notice, in Korean with the PID when known', () => {
    setLang('ko');
    const st = statusText({ state: 'connected', staleHub: { pid: 123 } }, 18741);
    expect(st.ok).toBe(true);
    expect(st.notice).toBe('오래된 MCP 브리지가 연결을 맡고 있어 다른 세션의 브라우저 호출이 실패합니다. 그 브리지를 띄운 앱(예: Codex, Claude Code 세션)을 재시작하세요. (PID 123)');
    expect(statusText({ state: 'connected' }, 18741).notice).toBeUndefined();
    expect(staleHubNotice({})).not.toContain('PID');
  });

  it('the tool error is English and names the PID', () => {
    setLang('ko');
    const text = staleHubToolError({ pid: 9 });
    expect(text).toMatch(/outdated MCP bridge/);
    expect(text).toMatch(/Restart|restart/);
    expect(text).toContain('(PID 9)');
  });
});
