import { describe, expect, it } from 'vitest';
import { loadAll } from '../../src/lib/read/load-all';
import { loadAllArgs } from '../../src/lib/read/limits';
import type { ScrollState } from '../../src/lib/read/injected-read';
import type { BrowserController } from '../../src/lib/browser/actions';

const CLIENT = 200;
const ROW = 50;

/**
 * A feed that loads its next 10 rows only when a scroll MOVES the view onto the bottom, and whose
 * loader misses some of those arrivals (a throttled handler, a busy flag, a late scroll event).
 * A page already at the bottom gets no further scroll event unless something scrolls it away first.
 */
function feedThatMissesTriggers(pages: number, missed: ReadonlySet<number>) {
  let count = 20;
  let top = 0;
  let arrivals = 0;
  let pending = false;
  let loaded = 0;
  const height = () => count * ROW;
  const atBottom = () => top + CLIENT >= height() - 2;
  const state = (): ScrollState => ({ token: 'tok', url: 'https://feed.test/', height: height(), top, client: CLIENT, atBottom: atBottom(), atTop: top <= 2, scroller: 'window' });
  const b = {
    tabId: 1,
    tab: async () => ({ url: 'https://feed.test/', status: 'complete' }),
    scrollStep: async (mode: string) => {
      const before = top;
      if (mode === 'top') top = 0;
      if (mode === 'bottom') top = height();
      if (mode === 'step') top += Math.round(CLIENT * 0.85);
      if (mode === 'stepUp') top -= Math.round(CLIENT * 0.85);
      top = Math.max(0, Math.min(top, height() - CLIENT));
      if (top !== before && atBottom() && loaded < pages) {
        arrivals++;
        if (!missed.has(arrivals)) pending = true;
      }
      return state();
    },
    fullText: async () => ({ text: Array.from({ length: count }, (_, i) => `Row ${i + 1}`).join('\n'), total: 0 }),
    settle: async () => {
      if (!pending) return;
      pending = false;
      loaded++;
      count += 10;
    },
  };
  return { b: b as unknown as BrowserController, rows: () => count };
}

describe('load_all: a page whose loader missed the arrival at the end', () => {
  it('scrolls away from the end and back before it calls a quiet page finished', async () => {
    // The second arrival at the bottom is missed: without a nudge the page sits at the bottom, quiet, with 2 pages unloaded.
    const page = feedThatMissesTriggers(3, new Set([2]));
    const run = await loadAll(page.b, loadAllArgs({}));
    expect(run.reason).toBe('end reached');
    expect(page.rows()).toBe(50);
    expect(run.collected.lines).toHaveLength(50);
  });

  it('still ends after two quiet rounds on a page that is really finished', async () => {
    const page = feedThatMissesTriggers(1, new Set());
    const run = await loadAll(page.b, loadAllArgs({}));
    expect(run.reason).toBe('end reached');
    expect(page.rows()).toBe(30);
  });
});
