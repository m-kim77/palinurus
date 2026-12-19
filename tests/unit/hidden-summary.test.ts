import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildHiddenSummary, outputScale, summaryFileName, type SummaryPort } from '../../src/lib/browser/hidden-summary';
import type { HiddenItem } from '../../src/lib/browser/injected-snapshot';
import { setLang } from '../../src/lib/i18n';

const item = (over: Partial<HiddenItem> = {}): HiddenItem => ({ ref: 1, role: 'checkbox', name: 'a', label: 'yes', reason: 'tiny', rect: { left: 500, top: 400, width: 1, height: 1 }, nearText: '', ...over });
const input = (items: HiddenItem[], more = 0) => ({ origin: 'https://love.example', path: '/e.do', items, more, now: new Date(2026, 11, 18, 23, 5) });

function fixture(captured: (string | undefined)[] | ((n: number) => (string | undefined)[])) {
  const port: SummaryPort = {
    pageSize: vi.fn(async () => ({ width: 1280, height: 3000 })),
    captureClips: vi.fn(async (clips) => (typeof captured === 'function' ? captured(clips.length) : captured)),
  };
  const render = vi.fn(async () => 'data:image/png;base64,AAAA');
  return { port, render, deps: { measure: () => 7, render } };
}

beforeEach(() => setLang('en'));

describe('buildHiddenSummary', () => {
  it('captures one crop per item in page coordinates at the output scale and hands crops and layout to the drawer', async () => {
    const { port, render, deps } = fixture((n) => Array.from({ length: n }, (_, i) => `crop${i}`));
    const pic = await buildHiddenSummary(input([item(), item({ rect: { left: 100, top: 1500, width: 1, height: 1 } })]), port, { ...deps, scale: 2 });
    const clips = vi.mocked(port.captureClips).mock.calls[0][0];
    expect(clips).toHaveLength(2);
    expect(clips[0]).toEqual({ x: 291, y: 291, width: 420, height: 220, scale: 2 });
    expect(clips[1].y).toBe(1391);
    const [layout, crops, scale] = render.mock.calls[0] as unknown as [{ rows: unknown[] }, (string | undefined)[], number];
    expect(layout.rows).toHaveLength(2);
    expect(crops).toEqual(['crop0', 'crop1']);
    expect(scale).toBe(2);
    expect(pic).toMatchObject({ dataUrl: 'data:image/png;base64,AAAA', width: 920, scale: 2, count: 2 });
    expect(pic.height).toBeGreaterThan(300);
  });

  it('captures a crop that two items share only once', async () => {
    const { port, render, deps } = fixture((n) => Array.from({ length: n }, () => 'shared'));
    await buildHiddenSummary(input([item(), item({ ref: 2 })]), port, { ...deps, scale: 1 });
    expect(vi.mocked(port.captureClips).mock.calls[0][0]).toHaveLength(1);
    expect((render.mock.calls[0] as unknown[])[1]).toEqual(['shared', 'shared']);
  });

  it('still makes the picture when a crop could not be captured', async () => {
    const { port, render, deps } = fixture([undefined, 'ok']);
    const pic = await buildHiddenSummary(input([item(), item({ rect: { left: 100, top: 1500, width: 1, height: 1 } })]), port, { ...deps, scale: 1 });
    expect((render.mock.calls[0] as unknown[])[1]).toEqual([undefined, 'ok']);
    expect(pic.dataUrl).toContain('base64');
  });

  it('stops with the reason when pictures are withheld (the capture path refuses)', async () => {
    const { port, deps } = fixture([]);
    vi.mocked(port.captureClips).mockRejectedValue(new Error('A CAPTCHA is shown'));
    await expect(buildHiddenSummary(input([item()]), port, { ...deps, scale: 1 })).rejects.toThrow('A CAPTCHA is shown');
  });

  it('counts the items beyond the listed ones in the total', async () => {
    const { port, deps } = fixture(['x']);
    const pic = await buildHiddenSummary(input([item()], 4), port, { ...deps, scale: 1 });
    expect(pic.count).toBe(5);
  });
});

describe('outputScale', () => {
  it('follows the screen up to 2 and never goes below 1', () => {
    expect(outputScale(920, 1000, 1)).toBe(1);
    expect(outputScale(920, 1000, 2)).toBe(2);
    expect(outputScale(920, 1000, 3)).toBe(2);
    expect(outputScale(920, 1000, 0)).toBe(1);
  });
  it('is lowered so the picture stays within the pixel cap', () => {
    const s = outputScale(920, 4200, 2);
    expect(s).toBeLessThan(2);
    expect(920 * s * 4200 * s).toBeLessThanOrEqual(8_000_000);
  });
});

describe('summaryFileName', () => {
  it('names the host and the time', () => {
    expect(summaryFileName('https://love.seoul.go.kr', new Date(2026, 11, 18, 23, 5))).toBe('palinurus-hidden-love.seoul.go.kr-20261218-2305.png');
  });
  it('keeps odd characters and ports out of the name', () => {
    expect(summaryFileName('http://localhost:8080', new Date(2026, 0, 2, 3, 4))).toBe('palinurus-hidden-localhost-20260102-0304.png');
    expect(summaryFileName('not a url', new Date(2026, 0, 2, 3, 4))).toBe('palinurus-hidden-page-20260102-0304.png');
  });
});
