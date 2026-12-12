import { describe, expect, it } from 'vitest';
import { bandLabels, overviewLayout, overviewPlacements, overviewSize, partRange, planParts, SHOT, screenshotRequest, shotText } from '../../src/lib/browser/shot-plan';

describe('screenshot arguments', () => {
  it('do what screenshot always did with neither overview nor part', () => {
    expect(screenshotRequest({})).toEqual({ kind: 'viewport' });
    expect(screenshotRequest({ overview: false })).toEqual({ kind: 'viewport' });
  });

  it('ask for the overview', () => {
    expect(screenshotRequest({ overview: true })).toEqual({ kind: 'overview', page: 1 });
    expect(screenshotRequest({ overview: 'true' })).toEqual({ kind: 'overview', page: 1 });
  });

  it('ask for parts by number, 1-based, once each, at most three', () => {
    expect(screenshotRequest({ part: 2 })).toEqual({ kind: 'parts', parts: [2], dropped: [] });
    expect(screenshotRequest({ parts: [3, '1', 3] })).toEqual({ kind: 'parts', parts: [3, 1], dropped: [] });
    expect(screenshotRequest({ part: 5, parts: [1, 2, 3] })).toEqual({ kind: 'parts', parts: [5, 1, 2], dropped: [3] });
  });

  it('refuse unreadable part numbers and asking for both at once, with a message a model can act on', () => {
    expect(screenshotRequest({ part: 0 })).toMatchObject({ kind: 'error' });
    expect(screenshotRequest({ parts: ['x'] })).toMatchObject({ kind: 'error' });
    const both = screenshotRequest({ overview: true, part: 1 });
    expect(both.kind).toBe('error');
    expect(both.kind === 'error' && both.message).toMatch(/either/);
  });
});

describe('screen-height parts', () => {
  it('cut the page into parts one viewport high, the last one shorter', () => {
    const plan = planParts({ pageHeight: 2500, viewHeight: 800 });
    expect(plan).toEqual({ parts: 4, capturedHeight: 2500, pageHeight: 2500, viewHeight: 800, cut: false });
    expect(partRange(plan, 1)).toEqual({ top: 0, height: 800 });
    expect(partRange(plan, 4)).toEqual({ top: 2400, height: 100 });
  });

  it('count a page no taller than the window as one part', () => {
    expect(planParts({ pageHeight: 600, viewHeight: 800 })).toMatchObject({ parts: 1, capturedHeight: 600 });
    expect(planParts({ pageHeight: 0, viewHeight: 800 })).toMatchObject({ parts: 1, capturedHeight: 800 });
  });

  it('cap the captured height at 30 screens and say it was cut', () => {
    const plan = planParts({ pageHeight: 100_000, viewHeight: 800 });
    expect(SHOT.maxScreens).toBe(30);
    expect(plan).toMatchObject({ parts: 30, capturedHeight: 24_000, cut: true });
  });
});

describe('overview', () => {
  it('scales the long side down to at most 1568 px and never up', () => {
    expect(overviewSize(1280, 24_000)).toEqual({ width: 84, height: 1568, scale: 1568 / 24_000 });
    expect(overviewSize(3000, 1000)).toEqual({ width: 1568, height: 523, scale: 1568 / 3000 });
    expect(overviewSize(800, 600)).toEqual({ width: 800, height: 600, scale: 1 });
  });

  it('places one numbered band per part, in overview pixels', () => {
    const plan = planParts({ pageHeight: 2500, viewHeight: 800 });
    expect(bandLabels(plan, 0.5)).toEqual([
      { n: 1, y: 0, height: 400 },
      { n: 2, y: 400, height: 400 },
      { n: 3, y: 800, height: 400 },
      { n: 4, y: 1200, height: 50 },
    ]);
  });
});

describe('screenshot text', () => {
  const plan = planParts({ pageHeight: 2500, viewHeight: 800 });

  it('gives the number of parts and the page height with the overview', () => {
    const text = shotText({ kind: 'overview', page: 1 }, plan, []);
    expect(text).toMatch(/4 parts/);
    expect(text).toMatch(/2500 px/);
    expect(text).toMatch(/part: n/);
  });

  it('names each part attached, and the ones left out', () => {
    const text = shotText({ kind: 'parts', parts: [2, 9], dropped: [3] }, plan, [2]);
    expect(text).toMatch(/Part 2 of 4 \(y 800–1600 px\)/);
    expect(text).toMatch(/9.*no such part/);
    expect(text).toMatch(/3.*another call/);
  });

  it('says when the page was cut', () => {
    const cut = planParts({ pageHeight: 100_000, viewHeight: 800 });
    expect(shotText({ kind: 'overview', page: 1 }, cut, [])).toMatch(/first 24000 px.*30 screens/);
  });
});

describe('overview laid out in columns', () => {
  it('keeps one column for a page of up to about 6 screens', () => {
    const layout = overviewLayout({ pageWidth: 1280, viewHeight: 800, parts: 4 });
    expect(layout.columns).toBe(1);
    expect(layout.pages).toBe(1);
    expect(layout.scale).toBeCloseTo(overviewSize(1280, 3200).scale);
  });

  it('puts the bands of a 30-screen page side by side, each at least 250 px wide, within 1568 px', () => {
    const layout = overviewLayout({ pageWidth: 1280, viewHeight: 800, parts: 30 });
    expect(layout.columns).toBeGreaterThan(1);
    expect(layout.bandWidth).toBeGreaterThanOrEqual(SHOT.minBandWidth);
    expect(Math.max(layout.width, layout.height)).toBeLessThanOrEqual(SHOT.overviewMaxSide);
    expect(layout.pages).toBe(1);
    expect(layout.perPage).toBeGreaterThanOrEqual(30);
  });

  it('gives an 8-screen page two columns, which is wider than one', () => {
    const layout = overviewLayout({ pageWidth: 1280, viewHeight: 800, parts: 8 });
    expect(layout.columns).toBe(2);
    expect(layout.bandWidth).toBeGreaterThan(600);
    expect(layout.height).toBeLessThanOrEqual(SHOT.overviewMaxSide);
  });

  it('splits into overview pages when even columns cannot keep every band readable', () => {
    const layout = overviewLayout({ pageWidth: 1280, viewHeight: 800, parts: 30, maxSide: 600 });
    expect(layout.bandWidth).toBeGreaterThanOrEqual(SHOT.minBandWidth);
    expect(layout.pages).toBeGreaterThan(1);
    expect(layout.perPage * layout.pages).toBeGreaterThanOrEqual(30);
    expect(layout.width).toBeLessThanOrEqual(600);
    expect(layout.height).toBeLessThanOrEqual(600);
  });

  it('never asks for bands wider than the page itself (a narrow phone view)', () => {
    const layout = overviewLayout({ pageWidth: 200, viewHeight: 700, parts: 20 });
    expect(layout.bandWidth).toBeLessThanOrEqual(200);
    expect(layout.pages).toBe(1);
  });

  it('places bands top to bottom, then the next column, numbered like the parts', () => {
    const plan = planParts({ pageHeight: 8 * 800 - 300, viewHeight: 800 });
    const layout = overviewLayout({ pageWidth: 1280, viewHeight: 800, parts: plan.parts });
    const placed = overviewPlacements(plan, layout, 1);
    expect(placed.map((p) => p.n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(placed[0]).toMatchObject({ x: 0, y: 0, top: 0, height: 800 });
    expect(placed[1].x).toBe(0);
    expect(placed[1].y).toBeGreaterThan(0);
    expect(placed[4].x).toBeGreaterThan(placed[3].x);
    expect(placed[4].y).toBe(0);
    expect(placed[7].height).toBe(500);
  });

  it('numbers the bands of a later overview page after those of the earlier ones', () => {
    const plan = planParts({ pageHeight: 30 * 800, viewHeight: 800 });
    const layout = overviewLayout({ pageWidth: 1280, viewHeight: 800, parts: 30, maxSide: 600 });
    const second = overviewPlacements(plan, layout, 2);
    expect(second[0].n).toBe(layout.perPage + 1);
    expect(second[0]).toMatchObject({ x: 0, y: 0, top: layout.perPage * 800 });
    expect(overviewPlacements(plan, layout, layout.pages + 1)).toEqual([]);
  });

  it('reads overview_page, which implies the overview', () => {
    expect(screenshotRequest({ overview: true, overview_page: 2 })).toEqual({ kind: 'overview', page: 2 });
    expect(screenshotRequest({ overview_page: '3' })).toEqual({ kind: 'overview', page: 3 });
    expect(screenshotRequest({ overview_page: 0 })).toMatchObject({ kind: 'error' });
    expect(screenshotRequest({ overview_page: 2, part: 1 })).toMatchObject({ kind: 'error' });
  });

  it('says how the bands are laid out and how to get the next overview page', () => {
    const plan = planParts({ pageHeight: 30 * 800, viewHeight: 800 });
    const layout = overviewLayout({ pageWidth: 1280, viewHeight: 800, parts: 30, maxSide: 600 });
    const text = shotText({ kind: 'overview', page: 1 }, plan, [], layout);
    expect(text).toMatch(/columns/);
    expect(text).toMatch(new RegExp(`parts 1–${layout.perPage}`));
    expect(text).toMatch(/overview_page: 2/);
    const last = shotText({ kind: 'overview', page: layout.pages }, plan, [], layout);
    expect(last).not.toMatch(/overview_page: \d+ for the next/);
  });
});
