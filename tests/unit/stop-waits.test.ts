import { describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { loadAll } from '../../src/lib/read/load-all';
import { loadAllArgs } from '../../src/lib/read/limits';
import type { BrowserController } from '../../src/lib/browser/actions';
import type { ScrollState } from '../../src/lib/read/injected-read';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, sendCommand: async () => ({}), attach: async () => {} },
  tabs: { onCreated: { addListener: () => {} }, onUpdated: { addListener: () => {}, removeListener: () => {} }, onRemoved: { addListener: () => {}, removeListener: () => {} }, onReplaced: { addListener: () => {}, removeListener: () => {} } },
  scripting: { executeScript: async () => [{ result: undefined }] },
});
const { executeTool } = await import('../../src/lib/agent/tools');

setLang('en');

/** A tab whose waits never end on their own: only Stop can end them. */
function fakeBrowser() {
  return {
    tabId: 7,
    lastTarget: undefined,
    tab: async () => ({ id: 7, url: 'https://example.com/', title: 'Example' }),
    describe: async (ref: number) => (ref === 1 ? { role: 'button', name: 'Delete account', tag: 'button' } : undefined),
    secretFieldNear: async () => false,
    pressInfo: async () => ({ kind: 'control' }),
    submitLabel: async () => '',
    click: vi.fn(async (ref: number) => `Clicked [${ref}]`),
    // Like a controller made without the run's signal: it does not stop by itself.
    waitForText: vi.fn(() => new Promise<number | null>(() => {})),
    evaluateJs: vi.fn(async () => '1'),
    snapshotText: async () => '<page_snapshot>https://example.com/</page_snapshot>',
    settle: async () => {},
  };
}

/** Stops the run after `ms`. */
function stopAfter(ms: number): AbortSignal {
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), ms);
  return ctrl.signal;
}

/** An approval question that is never answered: a Stop answers it with no, as the panel's cards do. */
const unanswered = (signal: AbortSignal) => () => new Promise<boolean>((resolve) => signal.addEventListener('abort', () => resolve(false)));

const ctxFor = (b: unknown, extra: object = {}) => ({ browser: b as never, folders: [], vision: false, ...extra });

const STOPPED = /stopped by the user/i;

describe('Stop during a waiting tool', () => {
  it('ends wait at once and says the user stopped it, not that it waited', async () => {
    const signal = stopAfter(30);
    const started = Date.now();
    const r = await executeTool('wait', { seconds: 30 }, ctxFor(fakeBrowser(), { signal }));
    expect(Date.now() - started).toBeLessThan(2000);
    expect(r.aborted).toBe(true);
    expect(r.text).toMatch(STOPPED);
    expect(r.text).not.toMatch(/Waited/);
  });

  it('ends wait for text at once, even when the page check itself does not stop', async () => {
    const signal = stopAfter(30);
    const started = Date.now();
    const r = await executeTool('wait', { until_text: 'Done', seconds: 30 }, ctxFor(fakeBrowser(), { signal }));
    expect(Date.now() - started).toBeLessThan(2000);
    expect(r.aborted).toBe(true);
    expect(r.text).toMatch(STOPPED);
    expect(r.text).not.toMatch(/did not appear/);
  });

  it('reports a Stop during an approval question as stopped, not as declined', async () => {
    const signal = stopAfter(30);
    const b = fakeBrowser();
    const r = await executeTool('click', { ref: 1 }, ctxFor(b, { signal, confirm: unanswered(signal) }));
    expect(r.aborted).toBe(true);
    expect(r.declined).toBeFalsy();
    expect(r.text).toMatch(STOPPED);
    expect(r.text).not.toMatch(/declined/);
    expect(b.click).not.toHaveBeenCalled();
  });

  it('reports a Stop while evaluate_js waits for its approval as stopped', async () => {
    const signal = stopAfter(30);
    const b = fakeBrowser();
    const r = await executeTool('evaluate_js', { expression: '1 + 1' }, ctxFor(b, { signal, toolGroups: { dev: true }, confirmEval: unanswered(signal) }));
    expect(r.aborted).toBe(true);
    expect(r.declined).toBeFalsy();
    expect(r.text).toMatch(STOPPED);
    expect(b.evaluateJs).not.toHaveBeenCalled();
  });

  it('ends run_steps at a waiting step, says the user stopped it, and runs nothing after it', async () => {
    const signal = stopAfter(30);
    const b = fakeBrowser();
    const steps = [{ tool: 'wait', seconds: 30 }, { tool: 'click', ref: 2 }];
    const r = await executeTool('run_steps', { steps }, ctxFor(b, { signal }));
    expect(r.aborted).toBe(true);
    expect(r.text).toMatch(STOPPED);
    expect(r.text).toMatch(/2\. not run/);
    expect(b.click).not.toHaveBeenCalled();
  });
});

describe('Stop during load_all', () => {
  it('says the user stopped it, not that the time limit ran out, when Stop comes mid-step', async () => {
    let calls = 0;
    const state = (): ScrollState => ({ token: 'tok', url: 'https://feed.test/', height: 4000, top: 0, client: 200, atBottom: false, atTop: true, scroller: 'window' });
    const b = {
      tabId: 7,
      tab: async () => ({ url: 'https://feed.test/', status: 'complete' }),
      // The first look answers; the next step hangs until Stop.
      scrollStep: async () => (calls++ === 0 ? state() : new Promise<ScrollState>(() => {})),
      fullText: async () => ({ text: 'Row 1', total: 5 }),
      settle: async () => {},
    } as unknown as BrowserController;
    const run = await loadAll(b, loadAllArgs({ max_seconds: 60 }), stopAfter(30));
    expect(run.reason).toBe('stopped');
  });
});

it('cancels a click when Stop arrives during risk lookup', async () => {
  const ctrl = new AbortController();
  const b = fakeBrowser();
  b.pressInfo = async () => {
    ctrl.abort();
    return { kind: 'control' };
  };
  const r = await executeTool('click', { ref: 2 }, ctxFor(b, { signal: ctrl.signal, confirm: async () => true }));
  expect(b.click).not.toHaveBeenCalled();
  expect(r.aborted).toBe(true);
});

it('stops during the last target lookup even after approval', async () => {
  const ctrl = new AbortController();
  const b = fakeBrowser();
  const confirm = async () => {
    b.describe = async () => { ctrl.abort(); return undefined; };
    return true;
  };
  const result = await executeTool('click', { ref: 1 }, ctxFor(b, { signal: ctrl.signal, confirm }));
  expect(b.click).not.toHaveBeenCalled();
  expect(result.aborted).toBe(true);
});

it.each(['mouseMoved', 'mousePressed'])('checks Stop after %s without leaving a pressed button', async (stopAt) => {
  const { BrowserController } = await import('../../src/lib/browser/actions');
  const ctrl = new AbortController();
  const b = new BrowserController(7, ctrl.signal);
  const events: string[] = [];
  const locate = vi.spyOn(chrome.scripting, 'executeScript').mockImplementation(async () => [{ frameId: 0, documentId: 'doc', result: { ok: true, x: 4, y: 5 } }]);
  const send = vi.spyOn(chrome.debugger, 'sendCommand').mockImplementation(async (_target, method, params) => {
    if (method === 'Input.dispatchMouseEvent') {
      const type = (params as { type: string }).type;
      events.push(type);
      if (type === stopAt) ctrl.abort();
    }
    return {};
  });
  try {
    await expect(b.click(1, true)).rejects.toMatchObject({ name: 'AbortError' });
    expect(events).toEqual(stopAt === 'mouseMoved' ? ['mouseMoved'] : ['mouseMoved', 'mousePressed', 'mouseReleased']);
  } finally {
    send.mockRestore();
    locate.mockRestore();
  }
});

describe('Stop during cursor glide and smooth scroll', () => {
  it('aborts glide() immediately mid-glide and cancels pending click ripples', async () => {
    const { ActivityReporter, DEFAULT_ACTIVITY_OPTIONS, glide, setActivityOptions } = await import('../../src/lib/activity/activity');
    setActivityOptions({ ...DEFAULT_ACTIVITY_OPTIONS, speed: 'normal' });
    const called: string[] = [];
    const spy = vi.spyOn(chrome.scripting, 'executeScript').mockImplementation(async ({ func }: any) => {
      called.push(func.name);
      return [{ result: func.name === 'paintOverlay' || func.name === 'glideCursor' ? true : undefined }];
    });
    const reporter = new ActivityReporter('chat', 'Sonnet 5.5', { key: 'anthropic', color: '#D97757', group: 'orange' });
    try {
      await reporter.step('click', 7);
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(), 20);
      const started = Date.now();
      const moved = await glide(7, 50, 60, true, ctrl.signal);
      expect(moved).toBe(false);
      expect(Date.now() - started).toBeLessThan(150);
      expect(called).toContain('cancelGlide');
    } finally {
      await reporter.end();
      spy.mockRestore();
    }
  });

  it.each(['click', 'type', 'hover', 'drag'] as const)('stops %s during glide before any pointer action or second locate', async (action) => {
    const { ActivityReporter, DEFAULT_ACTIVITY_OPTIONS, setActivityOptions } = await import('../../src/lib/activity/activity');
    const { BrowserController } = await import('../../src/lib/browser/actions');
    setActivityOptions({ ...DEFAULT_ACTIVITY_OPTIONS, speed: 'normal' });
    const ctrl = new AbortController();
    const b = new BrowserController(7, ctrl.signal);
    const locateCalls: unknown[][] = [];
    const mouseEvents: string[] = [];
    const execSpy = vi.spyOn(chrome.scripting, 'executeScript').mockImplementation(async ({ func, args }: any) => {
      if (func.name === 'locateRef') locateCalls.push(args);
      if (func.name === 'glideCursor') setTimeout(() => ctrl.abort(), 20);
      if (func.name === 'paintOverlay' || func.name === 'glideCursor') return [{ result: true }];
      return [{ frameId: 0, documentId: 'doc', result: { ok: true, x: 40, y: 50, tag: 'button', kind: 'other', viewport: { w: 800, h: 600 } } }];
    });
    const sendSpy = vi.spyOn(chrome.debugger, 'sendCommand').mockImplementation(async (_target, method, params) => {
      if (method.startsWith('Input.')) mouseEvents.push(`${method}:${(params as { type?: string })?.type ?? ''}`);
      return {};
    });
    const reporter = new ActivityReporter('chat', 'Sonnet 5.5', { key: 'anthropic', color: '#D97757', group: 'orange' });
    try {
      await reporter.step(action, 7);
      const run =
        action === 'click'
          ? b.click(1)
          : action === 'type'
            ? b.type(1, 'hello')
            : action === 'hover'
              ? b.hover(1)
              : b.drag(1, { dx: 100, dy: 0 });
      await expect(run).rejects.toMatchObject({ name: 'AbortError' });
      expect(locateCalls).toHaveLength(1);
      expect(mouseEvents).toEqual([]);
    } finally {
      await reporter.end();
      sendSpy.mockRestore();
      execSpy.mockRestore();
    }
  });

  it('stops smooth scroll immediately when aborted between wheel steps', async () => {
    const { ActivityReporter, DEFAULT_ACTIVITY_OPTIONS, setActivityOptions } = await import('../../src/lib/activity/activity');
    const { BrowserController } = await import('../../src/lib/browser/actions');
    setActivityOptions({ ...DEFAULT_ACTIVITY_OPTIONS, speed: 'normal' });
    const ctrl = new AbortController();
    const b = new BrowserController(7, ctrl.signal);
    const wheels: unknown[] = [];
    const execSpy = vi.spyOn(chrome.scripting, 'executeScript').mockImplementation(async ({ func }: any) => {
      if (func.name === 'paintOverlay') return [{ result: true }];
      return [{ result: { x: 100, y: 100, w: 800, h: 600 } }];
    });
    const sendSpy = vi.spyOn(chrome.debugger, 'sendCommand').mockImplementation(async (_target, method, params) => {
      if (method === 'Input.dispatchMouseEvent') {
        wheels.push(params);
        if (wheels.length === 2) ctrl.abort();
      }
      return {};
    });
    const reporter = new ActivityReporter('chat', 'Sonnet 5.5', { key: 'anthropic', color: '#D97757', group: 'orange' });
    try {
      await reporter.step('scroll', 7);
      await expect(b.scroll('down', 600)).rejects.toMatchObject({ name: 'AbortError' });
      expect(wheels).toHaveLength(2);
    } finally {
      await reporter.end();
      sendSpy.mockRestore();
      execSpy.mockRestore();
    }
  });
});
