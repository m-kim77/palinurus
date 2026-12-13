import { beforeEach, describe, expect, it, vi } from 'vitest';

// Which page functions ran in which tab, and what they returned.
const calls: { tabId: number; fn: string; args: unknown[] }[] = [];
const pageOverlays = new Set<number>();
let pageAnswers = true;
/** Holds the next paint until released: a page slow to answer. */
let hold: Promise<void> | null = null;
vi.stubGlobal('chrome', {
  scripting: {
    executeScript: async ({ target, func, args }: { target: { tabId: number }; func: { name: string }; args: unknown[] }) => {
      calls.push({ tabId: target.tabId, fn: func.name, args });
      if (func.name === 'paintOverlay') {
        if (hold) {
          const h = hold;
          hold = null;
          await h;
        }
        if (pageAnswers) pageOverlays.add(target.tabId);
        return [{ result: pageAnswers }];
      }
      if (func.name === 'clearOverlay') {
        pageOverlays.delete(target.tabId);
        return [{ result: undefined }];
      }
      if (func.name === 'setOverlayHidden') {
        return [{ result: args[0] === true && pageOverlays.has(target.tabId) }];
      }
      return [{ result: func.name === 'glideCursor' ? pageAnswers : undefined }];
    },
  },
});
const { ActivityReporter, activityEntries, DEFAULT_ACTIVITY_OPTIONS, glide, onActivityChange, paintedTabs, scrollSteps, setActivityOptions, withIndicatorsHidden } = await import('../../src/lib/activity/activity');
const { DEFAULT_BRAND } = await import('../../src/lib/activity/brand');

beforeEach(() => {
  calls.length = 0;
  pageOverlays.clear();
  pageAnswers = true;
  hold = null;
  setActivityOptions({ ...DEFAULT_ACTIVITY_OPTIONS, speed: 'fast' });
});

const fns = (tabId?: number) => calls.filter((c) => tabId == null || c.tabId === tabId).map((c) => c.fn);

describe('ActivityReporter', () => {
  it('paints the tab it works in, with an arrival only when it comes to a new tab', async () => {
    const r = new ActivityReporter('mcp', 'Claude Code', DEFAULT_BRAND);
    await r.step('click', 7);
    await r.step('type', 7);
    const paints = calls.filter((c) => c.fn === 'paintOverlay').map((c) => c.args[0] as { arrive: string | null; text: string });
    expect(paints[0].arrive).toContain('Claude Code');
    expect(paints[1].arrive).toBeNull();
    expect(activityEntries()).toMatchObject([{ who: 'Claude Code', tabId: 7, tool: 'type', source: 'mcp' }]);
    await r.end();
  });

  it('takes the indicators off the old tab when it moves, and off everything when it ends', async () => {
    const seen: number[] = [];
    const off = onActivityChange(() => seen.push(activityEntries().length));
    const r = new ActivityReporter('chat', 'Sonnet 5.5', DEFAULT_BRAND, () => undefined);
    await r.step('get_page', 1);
    await r.step('click', 2);
    expect(fns(1)).toEqual(['paintOverlay', 'clearOverlay']);
    await r.end();
    expect(fns(2)).toEqual(['paintOverlay', 'clearOverlay']);
    expect(activityEntries()).toEqual([]);
    expect(seen.at(-1)).toBe(0);
    off();
  });

  it('paints nothing when every indicator is off, and motion stays off there', async () => {
    setActivityOptions({ border: false, cursor: false, smoothScroll: false, speed: 'normal' });
    const r = new ActivityReporter('chat', 'Sonnet 5.5', DEFAULT_BRAND);
    await r.step('click', 3);
    await glide(3, 10, 10, true);
    expect(fns(3)).toEqual([]);
    expect(scrollSteps(3)).toEqual({ steps: 1, gapMs: 0 });
    expect(activityEntries()).toHaveLength(1);
    await r.end();
  });
});

describe('motion and captures', () => {
  it('glides and scrolls in steps only in a tab a reporter paints', async () => {
    await glide(4, 10, 10, true);
    expect(fns(4)).toEqual([]);
    expect(scrollSteps(4).steps).toBe(1);
    const r = new ActivityReporter('chat', 'Sonnet 5.5', DEFAULT_BRAND);
    await r.step('click', 4);
    expect(await glide(4, 10.6, 20.2, true)).toBe(true);
    expect(calls.at(-1)).toMatchObject({ fn: 'glideCursor', args: [11, 20, 140, true] });
    expect(scrollSteps(4).steps).toBeGreaterThan(1);
    setActivityOptions({ ...DEFAULT_ACTIVITY_OPTIONS, cursor: false, smoothScroll: false });
    calls.length = 0;
    await glide(4, 10, 10, true);
    expect(fns()).toEqual([]);
    expect(scrollSteps(4).steps).toBe(1);
    await r.end();
  });

  it('hides the indicators around a capture, and shows them again even when it fails', async () => {
    expect(await withIndicatorsHidden(5, async () => 'shot')).toBe('shot');
    // No overlay in the page: checked once, never tried to unhide.
    expect(calls.map((c) => [c.fn, c.args[0]])).toEqual([['setOverlayHidden', true]]);
    const r = new ActivityReporter('chat', 'Sonnet 5.5', DEFAULT_BRAND);
    await r.step('screenshot', 5);
    calls.length = 0;
    await expect(withIndicatorsHidden(5, async () => Promise.reject(new Error('no')))).rejects.toThrow('no');
    expect(calls.map((c) => [c.fn, c.args[0]])).toEqual([
      ['setOverlayHidden', true],
      ['setOverlayHidden', false],
    ]);
    await r.end();
  });

  it('hides an overlay drawn by another context even when this process has no painted record', async () => {
    // Simulates the background service worker capturing a tab painted by the side panel.
    pageOverlays.add(99);
    expect(paintedTabs()).not.toContain(99);
    expect(await withIndicatorsHidden(99, async () => 'shot')).toBe('shot');
    expect(calls.map((c) => [c.tabId, c.fn, c.args[0]])).toEqual([
      [99, 'setOverlayHidden', true],
      [99, 'setOverlayHidden', false],
    ]);
  });

  it('does not count a page that could not be painted', async () => {
    pageAnswers = false;
    const r = new ActivityReporter('chat', 'Sonnet 5.5', DEFAULT_BRAND);
    await r.step('click', 6);
    expect(paintedTabs()).not.toContain(6);
    expect(scrollSteps(6).steps).toBe(1);
    calls.length = 0;
    expect(await glide(6, 10, 10, true)).toBe(false);
    expect(fns()).toEqual([]);
    await r.end();
  });

  it('takes a paint off again when the work ended while it was on its way, without holding the call up', async () => {
    let release!: () => void;
    hold = new Promise((r) => (release = r));
    const r = new ActivityReporter('chat', 'Sonnet 5.5', DEFAULT_BRAND);
    const t0 = Date.now();
    await r.step('get_page', 8);
    expect(Date.now() - t0).toBeLessThan(1000);
    await r.end();
    release();
    await vi.waitFor(() => expect(fns(8)).toEqual(['paintOverlay', 'clearOverlay']));
    expect(paintedTabs()).not.toContain(8);
    expect(scrollSteps(8).steps).toBe(1);
  });

  it('takes the indicators away when every one is switched off during the work', async () => {
    const r = new ActivityReporter('chat', 'Sonnet 5.5', DEFAULT_BRAND);
    await r.step('click', 9);
    setActivityOptions({ border: false, cursor: false, smoothScroll: false, speed: 'normal' });
    await r.step('click', 9);
    expect(fns(9)).toEqual(['paintOverlay', 'clearOverlay']);
    await r.end();
  });
});
