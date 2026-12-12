import { describe, expect, it } from 'vitest';
import { pageShots, type Clip, type ShotPort } from '../../src/lib/browser/page-shots';
import type { ShotMetrics } from '../../src/lib/browser/injected-shot';
import type { ScrollState } from '../../src/lib/read/injected-read';

interface FakeOptions {
  height: number;
  client?: number;
  windowScrolls?: boolean;
  startTop?: number;
  /** The capture beyond the viewport fails. */
  refuseBeyond?: boolean;
}

function fakePort(o: FakeOptions) {
  const client = o.client ?? 800;
  let top = o.startTop ?? 0;
  const log: string[] = [];
  const clips: { clip: Clip; beyond: boolean }[] = [];
  const state = (): ScrollState => ({ token: 't', url: 'https://x.test/', height: o.height, top, client, atBottom: top + client >= o.height - 2, atTop: top <= 2, scroller: o.windowScrolls === false ? 'div#app' : 'window' });
  const metrics: ShotMetrics = o.windowScrolls === false ? { windowScrolls: false, x: 0, y: 60, width: 1000, height: client, scrollX: 0, scrollY: 0 } : { windowScrolls: true, x: 0, y: 0, width: 1000, height: client, scrollX: 0, scrollY: 0 };
  const port: ShotPort = {
    measure: async () => ({ state: state(), metrics }),
    capture: async (clip, beyond) => {
      if (beyond && o.refuseBeyond) throw new Error('refused');
      clips.push({ clip, beyond });
      log.push(`capture ${clip.y}+${clip.height}`);
      return 'AAAA';
    },
    scrollTo: async (y) => {
      top = Math.max(0, Math.min(y, o.height - client));
      log.push(`scroll ${top}`);
      return state();
    },
    hideTopFixed: async (hide) => void log.push(hide ? 'hide' : 'show'),
    pause: async () => {},
    renderOverview: async (pieces, size, placed) => {
      log.push(`overview ${size.width}x${size.height} pieces ${pieces.length} bands ${placed.map((p) => p.n).join(',')}`);
      return 'data:image/jpeg;base64,OVERVIEW';
    },
  };
  return { port, log, clips, top: () => top };
}

describe('screenshot parts', () => {
  it('captures parts beyond the viewport without scrolling the page', async () => {
    const f = fakePort({ height: 2500, startTop: 300 });
    const out = await pageShots(f.port, { kind: 'parts', parts: [2, 4], dropped: [] });
    expect(out.method).toBe('debugger');
    expect(out.images).toHaveLength(2);
    expect(f.clips.map((c) => [c.clip.y, c.clip.height, c.beyond])).toEqual([
      [800, 800, true],
      [2400, 100, true],
    ]);
    expect(f.log.some((l) => l.startsWith('scroll'))).toBe(false);
    expect(out.text).toMatch(/Part 2 of 4/);
  });

  it('falls back to scrolling when the capture beyond the viewport fails, hides top headers after part 1 and puts the page back', async () => {
    const f = fakePort({ height: 2500, startTop: 300, refuseBeyond: true });
    const out = await pageShots(f.port, { kind: 'parts', parts: [1, 4], dropped: [] });
    expect(out.method).toBe('scrolling');
    expect(out.images).toHaveLength(2);
    // Part 4 starts at 2400, but the page stops scrolling at 1700: the clip starts 700 px down the view.
    expect(f.clips.map((c) => [c.clip.y, c.clip.height])).toEqual([
      [0, 800],
      [2400, 100],
    ]);
    expect(f.log.indexOf('hide')).toBeGreaterThan(f.log.indexOf('capture 0+800'));
    expect(f.log.at(-2)).toBe('show');
    expect(f.top()).toBe(300);
  });

  it('scrolls a page that scrolls inside a container, clipping to the container', async () => {
    const f = fakePort({ height: 3000, client: 600, windowScrolls: false });
    const out = await pageShots(f.port, { kind: 'parts', parts: [2], dropped: [] });
    expect(out.method).toBe('scrolling');
    expect(f.clips[0].clip).toMatchObject({ y: 60, height: 600, width: 1000 });
  });

  it('refuses part numbers past the end with the number of parts', async () => {
    const f = fakePort({ height: 1000 });
    const out = await pageShots(f.port, { kind: 'parts', parts: [7], dropped: [] });
    expect(out.error).toBe(true);
    expect(out.images).toEqual([]);
    expect(out.text).toMatch(/no such part \(the page has 2\)/);
  });
});

describe('screenshot overview', () => {
  it('is one capture of the whole page scaled down through the debugger', async () => {
    const f = fakePort({ height: 4000 });
    const out = await pageShots(f.port, { kind: 'overview', page: 1 });
    expect(out.images).toEqual(['data:image/jpeg;base64,OVERVIEW']);
    expect(f.clips).toHaveLength(1);
    expect(f.clips[0].clip.scale).toBeCloseTo(1568 / 4000);
    expect(f.log.at(-1)).toMatch(/^overview 392x15(6\d) pieces 1 bands 1,2,3,4,5$/);
  });

  it('lays a long page out in columns from one capture, every band readable and the image within 1568 px', async () => {
    const f = fakePort({ height: 24_000 });
    const out = await pageShots(f.port, { kind: 'overview', page: 1 });
    expect(f.clips).toHaveLength(1);
    expect(f.clips[0].clip).toMatchObject({ y: 0, height: 24_000 });
    expect(f.clips[0].clip.scale * 1000).toBeGreaterThanOrEqual(250);
    const [w, h] = /overview (\d+)x(\d+)/.exec(f.log.at(-1)!)!.slice(1).map(Number);
    expect(Math.max(w, h)).toBeLessThanOrEqual(1568);
    expect(f.log.at(-1)).toMatch(/bands 1,2,3,.*,30$/);
    expect(out.text).toMatch(/columns/);
  });

  it('is stitched from one small capture per part when the page must be scrolled, and caps the height', async () => {
    const f = fakePort({ height: 100_000, client: 800, windowScrolls: false });
    const out = await pageShots(f.port, { kind: 'overview', page: 1 });
    expect(f.clips).toHaveLength(30);
    expect(f.log.find((l) => l.startsWith('overview'))).toMatch(/pieces 30 bands 1,.*,30$/);
    expect(out.text).toMatch(/first 24000 px/);
  });

  it('refuses an overview page past the last one without capturing', async () => {
    const f = fakePort({ height: 4000 });
    const out = await pageShots(f.port, { kind: 'overview', page: 2 });
    expect(out.error).toBe(true);
    expect(out.images).toEqual([]);
    expect(f.clips).toHaveLength(0);
    expect(out.text).toMatch(/no overview_page 2/);
  });
});
