import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';

let tabInfo: Record<string, unknown> = { url: 'https://example.com/form' };
let tabsGetCalls = 0;
vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, sendCommand: async () => ({}), attach: async () => {} },
  tabs: {
    onCreated: { addListener: () => {} },
    onUpdated: { addListener: () => {}, removeListener: () => {} },
    onRemoved: { addListener: () => {}, removeListener: () => {} },
    onReplaced: { addListener: () => {}, removeListener: () => {} },
    get: async (id: number) => {
      tabsGetCalls += 1;
      return { id, ...tabInfo };
    },
  },
  scripting: { executeScript: async () => [{ result: undefined }] },
});
const { executeTool } = await import('../../src/lib/agent/tools');
const { tabHealth } = await import('../../src/lib/browser/tab-health');
const { runLock } = await import('../../src/lib/agent/runlock');
const { ACTION_TIMEOUT_MS, SLOW_AFTER_MS, timed } = await import('../../src/lib/browser/action-deadline');
const { rememberSnapshot } = await import('../../src/lib/browser/delta');

setLang('en');

/** A browser whose click never answers until `release()` (a tab that does not respond). */
function fakeBrowser(opts: { stuckOn?: number[]; hangSnapshot?: boolean } = {}) {
  const calls: string[] = [];
  let release: () => void = () => {};
  let doc = 'doc-1';
  const b = {
    tabId: 9,
    lastTarget: undefined as unknown,
    tab: async () => ({ id: 9, url: 'https://example.com/form', title: 'Form' }),
    secretFieldNear: async () => false,
    describe: async () => undefined,
    submitLabel: async () => '',
    navTarget: async () => '',
    click: vi.fn(async (ref: number) => {
      calls.push(`click ${ref}`);
      if (opts.stuckOn?.includes(ref)) await new Promise<void>((resolve) => (release = resolve));
      return `Clicked [${ref}]`;
    }),
    fieldState: async () => ({ found: true, tag: 'input', inputType: 'text', role: 'textbox' }),
    documentMark: async () => doc,
    captchaProbe: async () => ({ url: 'https://example.com/form', title: 'Form', frames: [], widgets: [], cfMarkers: [], plain: [] }),
    snapshotText: vi.fn(async () => {
      if (opts.hangSnapshot) await new Promise<void>(() => {});
      return '<page_snapshot>\nURL: https://example.com/form\nPage\n</page_snapshot>';
    }),
    screenshot: async () => '',
    settle: async () => {},
  };
  return { b, calls, release: () => release() };
}
const ctxFor = (b: unknown, extra: object = {}) => ({ browser: b as never, folders: [], vision: false, ...extra });

describe('the 30 s limit of one browser action (workspaces §5.3)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    tabHealth.reset();
    tabInfo = { url: 'https://example.com/form' };
    tabsGetCalls = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['find', 'screenshot'])('releases a stalled %s and blocks only its tab', async (name) => {
    const { b } = fakeBrowser({});
    const pending = executeTool(name, { query: 'button' }, ctxFor({ ...b, [name]: () => new Promise(() => {}) }));
    await vi.advanceTimersByTimeAsync(ACTION_TIMEOUT_MS + 1);
    expect(await pending).toMatchObject({ error: true, timedOut: true });
    expect(tabHealth.isBlocked(9)).toBe(true);
    expect(tabHealth.isBlocked(10)).toBe(false);
  });

  it('stops a hung page read immediately even when Chrome ignores the signal', async () => {
    const { b } = fakeBrowser({ hangSnapshot: true });
    const stop = new AbortController();
    const pending = executeTool('get_page', {}, ctxFor(b, { signal: stop.signal }));
    await vi.advanceTimersByTimeAsync(10);
    stop.abort();
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ aborted: true });
    expect(tabHealth.isBlocked(9)).toBe(false);
  });

  it('holds a stuck challenge probe to the action deadline before any help card opens', async () => {
    const { b } = fakeBrowser({});
    const pending = executeTool('click', { ref: 1 }, ctxFor({ ...b, captchaProbe: () => new Promise(() => {}) }));
    await vi.advanceTimersByTimeAsync(ACTION_TIMEOUT_MS + 1);
    expect(await pending).toMatchObject({ timedOut: true });
  });

  it('ends a click that gets no answer as a timeout, unconfirmed, and blocks the tab', async () => {
    const { b } = fakeBrowser({ stuckOn: [1] });
    const pending = executeTool('click', { ref: 1 }, ctxFor(b));
    await vi.advanceTimersByTimeAsync(ACTION_TIMEOUT_MS + 1);
    const r = await pending;
    expect(r.error).toBe(true);
    expect(r.timedOut).toBe(true);
    expect(r.text).toMatch(/30 seconds/);
    expect(r.text).toMatch(/unconfirmed/i);
    expect(r.text).toMatch(/Do not repeat/);
    expect(r.text).not.toMatch(/<page_snapshot>/);
    expect(tabHealth.isBlocked(9)).toBe(true);
  });

  it('blocks further actions and reads on that tab until a state recheck, then lets them go', async () => {
    const { b, calls } = fakeBrowser({ stuckOn: [1] });
    const pending = executeTool('click', { ref: 1 }, ctxFor(b));
    await vi.advanceTimersByTimeAsync(ACTION_TIMEOUT_MS + 1);
    await pending;
    const again = await executeTool('click', { ref: 2 }, ctxFor(b));
    expect(again.timedOut).toBe(true);
    expect(calls).toEqual(['click 1']);
    const read = await executeTool('get_page', {}, ctxFor(b));
    expect(read.timedOut).toBe(true);
    await tabHealth.recheck(9);
    expect(tabHealth.isBlocked(9)).toBe(false);
    const ok = await executeTool('click', { ref: 2 }, ctxFor(b));
    expect(ok.error).toBeFalsy();
  });

  it('a late result of the timed-out action cannot clear or change what a newer action found', async () => {
    const { b, release } = fakeBrowser({ stuckOn: [1] });
    const first = executeTool('click', { ref: 1 }, ctxFor(b));
    await vi.advanceTimersByTimeAsync(ACTION_TIMEOUT_MS + 1);
    await first;
    const timeoutToken = tabHealth.get(9)!.token;
    release(); // the old click finally answers
    await vi.advanceTimersByTimeAsync(1000);
    expect(tabHealth.get(9)?.token).toBe(timeoutToken);
    expect(tabHealth.isBlocked(9)).toBe(true);
    // Only the token that made an entry may clear it.
    tabHealth.clearIf(9, timeoutToken + 100);
    expect(tabHealth.isBlocked(9)).toBe(true);
  });

  it('releases the session lock at the timeout instead of holding it for the stuck browser', async () => {
    const { b } = fakeBrowser({ stuckOn: [1] });
    const release = await runLock.take('lane-a');
    expect(typeof release).toBe('function');
    const waiting = runLock.take('lane-a');
    let got = false;
    void waiting.then(() => (got = true));
    const call = executeTool('click', { ref: 1 }, ctxFor(b)).finally(() => (release as () => void)());
    await vi.advanceTimersByTimeAsync(ACTION_TIMEOUT_MS + 1);
    await call;
    await vi.advanceTimersByTimeAsync(0);
    expect(got).toBe(true);
    const next = await waiting;
    (next as () => void)();
  });

  it('does not count the time an approval waits for the user', async () => {
    const { b } = fakeBrowser();
    b.describe = (async () => ({ role: 'button', name: 'Pay now', tag: 'button' })) as never;
    let answer: (v: boolean) => void = () => {};
    const confirm = vi.fn(() => new Promise<boolean>((resolve) => (answer = resolve)));
    const call = executeTool('click', { ref: 1 }, ctxFor(b, { confirm }));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(confirm).toHaveBeenCalled();
    answer(true);
    const r = await call;
    expect(r.timedOut).toBeUndefined();
    expect(r.error).toBeFalsy();
  });

  it('run_steps applies the limit per step, stops after the timed-out one, and does not read the page', async () => {
    const { b, calls } = fakeBrowser({ stuckOn: [2] });
    const call = executeTool('run_steps', { steps: [{ tool: 'click', ref: 1 }, { tool: 'click', ref: 2 }, { tool: 'click', ref: 3 }] }, ctxFor(b));
    await vi.advanceTimersByTimeAsync(ACTION_TIMEOUT_MS + 1);
    const r = await call;
    expect(calls).toEqual(['click 1', 'click 2']);
    expect(r.timedOut).toBe(true);
    expect(r.error).toBe(true);
    expect(r.text).toMatch(/1\. done/);
    expect(r.text).toMatch(/2\. failed/);
    expect(r.text).toMatch(/3\. not run/);
    expect(r.text).toMatch(/unconfirmed/);
    expect(b.snapshotText).not.toHaveBeenCalled();
  });

  it('run_steps and fill_form put the final page read under the limit too: unconfirmed, tab blocked, steps kept', async () => {
    for (const [tool, args] of [
      ['run_steps', { steps: [{ tool: 'click', ref: 1 }] }],
      ['fill_form', { fields: [{ ref: 1, value: 'x' }] }],
    ] as const) {
      tabHealth.reset();
      const { b } = fakeBrowser({ hangSnapshot: true });
      const call = executeTool(tool, args as Record<string, unknown>, ctxFor(b));
      await vi.advanceTimersByTimeAsync(ACTION_TIMEOUT_MS + 1);
      const r = await call;
      expect(r.timedOut).toBe(true);
      expect(r.error).toBe(true);
      expect(r.text).toMatch(/unconfirmed/i);
      expect(tabHealth.isBlocked(9)).toBe(true);
    }
  });

  it('each run_steps step has its own 30 s: a long run of quick steps does not time out', async () => {
    const { b } = fakeBrowser();
    b.click = vi.fn(async (ref: number) => {
      await new Promise((r) => setTimeout(r, 20_000));
      return `Clicked [${ref}]`;
    }) as never;
    const call = executeTool('run_steps', { steps: [{ tool: 'click', ref: 1 }, { tool: 'click', ref: 2 }, { tool: 'click', ref: 3 }] }, ctxFor(b));
    await vi.advanceTimersByTimeAsync(70_000);
    const r = await call;
    expect(r.timedOut).toBeUndefined();
    expect(r.text).toMatch(/all 3 steps done/);
  });

  it('keeps the explicit wait limit of the wait tool', async () => {
    const { b } = fakeBrowser();
    const call = executeTool('wait', { seconds: 40 }, ctxFor(b));
    await vi.advanceTimersByTimeAsync(41_000);
    const r = await call;
    expect(r.timedOut).toBeUndefined();
  });

  it('shows the target tab and step once the tab is slow, and takes it away when the action ends', async () => {
    const { b, release } = fakeBrowser({ stuckOn: [1] });
    const call = executeTool('click', { ref: 1 }, ctxFor(b, { workspace: { lane: 'lane-a', name: 'Claude Code ①' } }));
    await vi.advanceTimersByTimeAsync(SLOW_AFTER_MS + 10);
    const issue = tabHealth.get(9);
    expect(issue).toMatchObject({ kind: 'unconfirmed', blocking: false, lane: 'lane-a', owner: 'Claude Code ①' });
    release();
    await vi.advanceTimersByTimeAsync(10);
    await call;
    expect(tabHealth.get(9)).toBeUndefined();
  });
});

describe('tab state before and during an action (workspaces §5.2)', () => {
  beforeEach(() => {
    tabHealth.reset();
    tabInfo = { url: 'https://example.com/form' };
  });

  it('a discarded tab: no page call, the old snapshot and refs dropped, and the user told that opening it may reload', async () => {
    tabInfo = { url: 'https://example.com/form', discarded: true };
    const { b, calls } = fakeBrowser();
    const memo = {};
    rememberSnapshot(memo, 9, 'old snapshot');
    const r = await executeTool('click', { ref: 1 }, ctxFor(b, { memo }));
    expect(calls).toEqual([]);
    expect(r.text).toMatch(/may reload the page/);
    expect(r.text).toMatch(/Do not reload this tab/);
    expect(tabHealth.get(9)).toMatchObject({ kind: 'discarded', blocking: true });
    expect((memo as { text?: string }).text).toBeUndefined();
  });

  it('a frozen tab: no page call and a suggestion to view the tab', async () => {
    tabInfo = { url: 'https://example.com/form', frozen: true, active: false };
    const { b, calls } = fakeBrowser();
    const r = await executeTool('get_page', {}, ctxFor(b));
    expect(calls).toEqual([]);
    expect(b.snapshotText).not.toHaveBeenCalled();
    expect(r.text).toMatch(/paused/);
    expect(r.text).toMatch(/View tab/);
    expect(tabHealth.get(9)).toMatchObject({ kind: 'frozen' });
  });

  it('never decides a tab is frozen from active:false or an unfocused window', async () => {
    tabInfo = { url: 'https://example.com/form', active: false, status: 'complete' };
    const { b, calls } = fakeBrowser();
    const r = await executeTool('click', { ref: 1 }, ctxFor(b));
    expect(calls).toEqual(['click 1']);
    expect(r.error).toBeFalsy();
    expect(tabHealth.get(9)).toBeUndefined();
  });

  it('an unknown frozen state is unconfirmed (not frozen) and falls through to the time limit', async () => {
    const { classifyTab, issueOf } = await import('../../src/lib/browser/tab-state');
    const state = classifyTab({ status: 'complete' });
    expect(state).toEqual({ condition: 'ready', frozenKnown: false });
    expect(issueOf(state)).toBe('unconfirmed');
    expect(issueOf(classifyTab({ status: 'complete', frozen: false }))).toBe('slow');
  });

  it('a loading tab goes on (the load wait decides), a tab that is gone is left to the scope', async () => {
    const { classifyTab } = await import('../../src/lib/browser/tab-state');
    expect(classifyTab({ status: 'loading' }).condition).toBe('loading');
    expect(classifyTab(null).condition).toBe('closed');
    expect(classifyTab({ discarded: true, status: 'complete' }).condition).toBe('discarded');
  });

  it('state recheck only reads: a recovered tab is let go, a still frozen one keeps its card', async () => {
    tabInfo = { url: 'https://example.com/form', frozen: true };
    const { b } = fakeBrowser();
    await executeTool('click', { ref: 1 }, ctxFor(b));
    const before = tabsGetCalls;
    expect(await tabHealth.recheck(9)).toBe('frozen');
    expect(tabHealth.isBlocked(9)).toBe(true);
    tabInfo = { url: 'https://example.com/form', frozen: false };
    expect(await tabHealth.recheck(9)).toBe('ready');
    expect(tabHealth.isBlocked(9)).toBe(false);
    expect(tabsGetCalls).toBeGreaterThan(before);
  });

  it('a tab event on a frozen entry rechecks it; a timed-out entry waits for the user', async () => {
    tabInfo = { url: 'https://example.com/form', frozen: true };
    const { b } = fakeBrowser();
    await executeTool('click', { ref: 1 }, ctxFor(b));
    tabInfo = { url: 'https://example.com/form', frozen: false };
    await tabHealth.onTabChanged(9);
    expect(tabHealth.get(9)).toBeUndefined();
    tabHealth.set({ tabId: 9, alias: 'T2', kind: 'timeout', step: '', since: 0, blocking: true, token: tabHealth.token() });
    await tabHealth.onTabChanged(9);
    expect(tabHealth.isBlocked(9)).toBe(true);
  });

  it('moves a tab’s entry to the new id when Chrome replaces the tab', () => {
    tabHealth.set({ tabId: 9, alias: 'T2', kind: 'timeout', step: '', since: 0, blocking: true, token: 1 });
    tabHealth.move(9, 12);
    expect(tabHealth.get(9)).toBeUndefined();
    expect(tabHealth.get(12)).toMatchObject({ alias: 'T2', blocking: true });
  });
});

describe('timed()', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('stops the work’s signal at the timeout and drops its late value', async () => {
    let aborted = false;
    let late: (v: string) => void = () => {};
    const p = timed((_c, signal) => {
      signal.addEventListener('abort', () => (aborted = true));
      return new Promise<string>((resolve) => (late = resolve));
    }, undefined);
    await vi.advanceTimersByTimeAsync(ACTION_TIMEOUT_MS);
    expect(await p).toMatchObject({ status: 'timeout' });
    expect(aborted).toBe(true);
    late('x');
  });

  it('the user’s Stop reaches the work', async () => {
    const stop = new AbortController();
    let aborted = false;
    const p = timed((_c, signal) => new Promise<number>((resolve) => {
      signal.addEventListener('abort', () => {
        aborted = true;
        resolve(1);
      });
    }), stop.signal);
    stop.abort();
    expect(await p).toEqual({ status: 'ok', value: 1 });
    expect(aborted).toBe(true);
  });
});
