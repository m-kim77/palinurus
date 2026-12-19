import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Focus emulation makes a page act focused while the user is in another tab: it is on only while
// a run holds the tab. The debugger itself leaves a tab nobody used for IDLE_DETACH_MS, unless a run
// holds it or the user keeps it (network view recording, held requests).

const sent: { tabId: number; method: string; params?: unknown }[] = [];
const detached: number[] = [];

function stubChrome() {
  sent.length = 0;
  detached.length = 0;
  vi.stubGlobal('chrome', {
    debugger: {
      onEvent: { addListener: () => {} },
      onDetach: { addListener: () => {} },
      attach: async () => {},
      detach: async ({ tabId }: { tabId: number }) => {
        detached.push(tabId);
      },
      sendCommand: async ({ tabId }: { tabId: number }, method: string, params?: unknown) => {
        sent.push({ tabId, method, params });
        return {};
      },
    },
  });
}

async function load() {
  vi.resetModules();
  const { debuggerManager, IDLE_DETACH_MS } = await import('../../src/lib/browser/debugger');
  const { tabGuard } = await import('../../src/lib/browser/tab-guard');
  return { debuggerManager, IDLE_DETACH_MS, tabGuard };
}

const focusCalls = (tabId: number) => sent.filter((s) => s.tabId === tabId && s.method === 'Emulation.setFocusEmulationEnabled').map((s) => (s.params as { enabled: boolean }).enabled);

beforeEach(() => {
  stubChrome();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('focus emulation follows the run that holds the tab', () => {
  it('attaching a tab no run holds does not turn focus emulation on', async () => {
    const { debuggerManager } = await load();
    await debuggerManager.attach(7);
    expect(focusCalls(7)).toEqual([]);
  });

  it('attaching a tab a run holds turns it on', async () => {
    const { debuggerManager, tabGuard } = await load();
    vi.stubGlobal('chrome', { ...chrome, tabs: { get: async () => ({ autoDiscardable: true }), update: async () => ({}) } });
    const owner = {};
    void tabGuard.acquire(8, owner);
    await debuggerManager.attach(8);
    expect(focusCalls(8)).toEqual([true]);
    tabGuard.release(8, owner);
  });
});

describe('the debugger leaves a tab left idle', () => {
  it('detaches after IDLE_DETACH_MS without a command, and not before', async () => {
    const { debuggerManager, IDLE_DETACH_MS } = await load();
    await debuggerManager.attach(1);
    await vi.advanceTimersByTimeAsync(IDLE_DETACH_MS - 1000);
    expect(detached).toEqual([]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(detached).toEqual([1]);
    expect(debuggerManager.isAttached(1)).toBe(false);
  });

  it('each command starts the idle time again', async () => {
    const { debuggerManager, IDLE_DETACH_MS } = await load();
    await debuggerManager.attach(2);
    await vi.advanceTimersByTimeAsync(IDLE_DETACH_MS - 1000);
    await debuggerManager.send(2, 'Runtime.evaluate', { expression: '1' });
    await vi.advanceTimersByTimeAsync(IDLE_DETACH_MS - 1000);
    expect(detached).toEqual([]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(detached).toEqual([2]);
  });

  it('a tab a run holds stays attached however long it waits, and leaves once the run lets go', async () => {
    const { debuggerManager, IDLE_DETACH_MS, tabGuard } = await load();
    vi.stubGlobal('chrome', { ...chrome, tabs: { get: async () => ({ autoDiscardable: true }), update: async () => ({}) } });
    const owner = {};
    void tabGuard.acquire(3, owner);
    await debuggerManager.attach(3);
    await vi.advanceTimersByTimeAsync(IDLE_DETACH_MS * 3);
    expect(detached).toEqual([]);
    tabGuard.release(3, owner);
    await vi.advanceTimersByTimeAsync(IDLE_DETACH_MS + 1000);
    expect(detached).toEqual([3]);
  });

  it('a tab the user keeps (network view, held requests) stays until the keep ends', async () => {
    const { debuggerManager, IDLE_DETACH_MS } = await load();
    await debuggerManager.attach(4);
    debuggerManager.keep(4, 'intercept', true);
    await vi.advanceTimersByTimeAsync(IDLE_DETACH_MS * 2);
    expect(detached).toEqual([]);
    debuggerManager.keep(4, 'intercept', false);
    await vi.advanceTimersByTimeAsync(IDLE_DETACH_MS + 1000);
    expect(detached).toEqual([4]);
  });

  it('a manual detach clears the timer and the keeps', async () => {
    const { debuggerManager, IDLE_DETACH_MS } = await load();
    await debuggerManager.attach(5);
    debuggerManager.keep(5, 'network-view', true);
    await debuggerManager.detach(5);
    expect(detached).toEqual([5]);
    await debuggerManager.attach(5);
    await vi.advanceTimersByTimeAsync(IDLE_DETACH_MS + 1000);
    expect(detached).toEqual([5, 5]);
  });
});
