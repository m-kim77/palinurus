import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadAll } from '../../src/lib/read/load-all';
import { loadAllArgs } from '../../src/lib/read/limits';
import type { ScrollState } from '../../src/lib/read/injected-read';
import type { BrowserController } from '../../src/lib/browser/actions';

const URL_A = 'https://chat.test/room';
const CLIENT = 200;
const ROW = 50;

interface FakeOptions {
  /** Rows at the start, numbered from `firstRow`. */
  rows: number;
  firstRow?: number;
  /** Rows shown at a time (a virtualized list); 0 = all rows are in the text. */
  window?: number;
  /** Where the page is scrolled when the run starts. */
  startTop?: number;
  /** What each settle does while `growths` lasts. */
  growth?: 'append' | 'prepend' | 'rotate';
  growths?: number;
  /** Milliseconds settle and the text read take (with fake timers). */
  settleMs?: number;
  textMs?: number;
}

/** A scrolling list in the shape load_all sees it. Rows are "Row n". */
function fakePage(o: FakeOptions) {
  let first = o.firstRow ?? 1;
  let count = o.rows;
  let top = o.startTop ?? 0;
  let grown = 0;
  const modes: string[] = [];
  const height = () => count * ROW;
  const clamp = () => (top = Math.max(0, Math.min(top, height() - CLIENT)));
  const state = (): ScrollState => ({ token: 'tok', url: URL_A, height: height(), top, client: CLIENT, atBottom: top + CLIENT >= height() - 2, atTop: top <= 2, scroller: 'div#log' });
  const wait = (ms = 0) => (ms ? new Promise<void>((r) => setTimeout(r, ms)) : Promise.resolve());
  const b = {
    tabId: 7,
    tab: async () => ({ url: URL_A, status: 'complete' }),
    scrollStep: async (mode: string) => {
      modes.push(mode);
      if (mode === 'top') top = 0;
      if (mode === 'bottom') top = height();
      if (mode === 'step') top += Math.round(CLIENT * 0.85);
      if (mode === 'stepUp') top -= Math.round(CLIENT * 0.85);
      clamp();
      return state();
    },
    fullText: async () => {
      await wait(o.textMs);
      const from = o.window ? Math.floor(top / ROW) : 0;
      const n = o.window ? Math.min(o.window, count - from) : count;
      return { text: Array.from({ length: n }, (_, i) => `Row ${first + from + i}`).join('\n'), total: 0 };
    },
    settle: async () => {
      await wait(o.settleMs);
      if (grown >= (o.growths ?? 0)) return;
      grown++;
      if (o.growth === 'append') count += 10;
      if (o.growth === 'prepend') {
        // A chat keeps the view where it was: the scroll position moves down by what came in above.
        first -= 10;
        count += 10;
        top += 10 * ROW;
      }
      if (o.growth === 'rotate') {
        // Drops its 10 oldest rows as it adds 10 new ones, and stays as tall.
        first += 10;
        top -= 10 * ROW;
        clamp();
      }
    },
  };
  return { b: b as unknown as BrowserController, modes, top: () => top };
}

const rowsOf = (lines: readonly string[]) => lines.map((l) => Number(l.replace('Row ', '')));

afterEach(() => vi.useRealTimers());

describe('load_all: where it starts', () => {
  it('starts where the page is scrolled now instead of jumping to the top', async () => {
    const page = fakePage({ rows: 20, startTop: 400, growth: 'append', growths: 1 });
    await loadAll(page.b, loadAllArgs({}));
    expect(page.modes).not.toContain('top');
  });

  it('jumps to the top first with from_top', async () => {
    const page = fakePage({ rows: 20, startTop: 400, window: 5 });
    const run = await loadAll(page.b, loadAllArgs({ from_top: true }));
    expect(page.modes[0]).toBe('top');
    expect(rowsOf(run.collected.lines)[0]).toBe(1);
  });

  it('reports rows above the start of a virtualized list as never seen, and none for a plain page', async () => {
    const virtual = await loadAll(fakePage({ rows: 40, startTop: 1000, window: 5 }).b, loadAllArgs({}));
    expect(virtual.startTop).toBe(1000);
    expect(virtual.startRowsDropped).toBe(true);
    expect(rowsOf(virtual.collected.lines)[0]).toBe(21);
    const plain = await loadAll(fakePage({ rows: 40, startTop: 1000 }).b, loadAllArgs({}));
    expect(plain.startRowsDropped).toBe(false);
  });
});

describe('load_all upward (chat histories)', () => {
  it('scrolls up, loads older rows until two rounds bring nothing new, and ends at the top', async () => {
    const page = fakePage({ rows: 10, firstRow: 31, startTop: 300, window: 6, growth: 'prepend', growths: 3 });
    const run = await loadAll(page.b, loadAllArgs({ direction: 'up' }));
    expect(run.reason).toBe('end reached');
    expect(run.direction).toBe('up');
    expect(page.top()).toBe(0);
    expect(page.modes).not.toContain('bottom');
    expect(page.modes.at(-1)).toBe('top');
    const rows = rowsOf(run.collected.lines);
    expect(rows).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
  });
});

describe('load_all on a page that shrinks or rotates its rows', () => {
  it('keeps every row it saw and stops once nothing new comes', async () => {
    const page = fakePage({ rows: 12, window: 0, growth: 'rotate', growths: 3 });
    const run = await loadAll(page.b, loadAllArgs({}));
    expect(run.reason).toBe('end reached');
    expect(rowsOf(run.collected.lines)).toEqual(Array.from({ length: 42 }, (_, i) => i + 1));
  });

  it('does not count a smaller height as growth', async () => {
    let height = 2000;
    const b = {
      tabId: 7,
      tab: async () => ({ url: URL_A, status: 'complete' }),
      scrollStep: async (): Promise<ScrollState> => ({ token: 'tok', url: URL_A, height, top: height - CLIENT, client: CLIENT, atBottom: true, atTop: false, scroller: 'window' }),
      fullText: async () => ({ text: 'Same text', total: 9 }),
      // Shrinks, then grows back to less than it once was: never growth.
      settle: async () => void (height = height === 2000 ? 1500 : 1800),
    } as unknown as BrowserController;
    const run = await loadAll(b, loadAllArgs({ max_rounds: 10 }));
    expect(run.reason).toBe('end reached');
    expect(run.rounds).toBe(2);
  });
});

describe('load_all time limit', () => {
  it('holds max_seconds on a slow page, ending scrolled to its end and reporting the time limit', async () => {
    vi.useFakeTimers();
    const page = fakePage({ rows: 20, growth: 'append', growths: 1000, settleMs: 7000, textMs: 2500 });
    const started = Date.now();
    let done = false;
    const running = loadAll(page.b, loadAllArgs({ max_seconds: 5 })).finally(() => (done = true));
    for (let i = 0; i < 400 && !done; i++) await vi.advanceTimersByTimeAsync(50);
    const run = await running;
    expect(run.reason).toBe('time limit');
    expect(Date.now() - started).toBeLessThanOrEqual(6000);
    expect(page.modes.at(-1)).toBe('bottom');
  });

  it('ends at the limit when a scroll step hangs (a page stuck in a script)', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const b = {
      tabId: 7,
      tab: async () => ({ url: URL_A, status: 'complete' }),
      scrollStep: (): Promise<ScrollState> => {
        calls++;
        // The first answers; every later one hangs.
        if (calls > 1) return new Promise(() => {});
        return Promise.resolve({ token: 'tok', url: URL_A, height: 5000, top: 0, client: CLIENT, atBottom: false, atTop: true, scroller: 'window' });
      },
      fullText: async () => ({ text: 'Row 1', total: 5 }),
      settle: async () => {},
    } as unknown as BrowserController;
    const started = Date.now();
    let done = false;
    const running = loadAll(b, loadAllArgs({ max_seconds: 3 })).finally(() => (done = true));
    for (let i = 0; i < 400 && !done; i++) await vi.advanceTimersByTimeAsync(50);
    const run = await running;
    expect(run.reason).toBe('time limit');
    expect(Date.now() - started).toBeLessThanOrEqual(4500);
  });
});
