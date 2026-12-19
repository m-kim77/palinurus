import { describe, expect, it, vi } from 'vitest';
import { pixelVisibility, type PixelPlan, type PixelPorts } from '../../src/lib/browser/pixel-check';
import type { RawPixels } from '../../src/lib/browser/visible-pixels';

const W = 40;
const H = 20;
function shot(dark: boolean, marker = false): RawPixels & { scale: number } {
  const data = new Uint8ClampedArray(W * H * 4).fill(255);
  // Our marker: a black and white square at the top left, 7px at scale 1.
  if (marker) for (let y = 0; y < 7; y++) for (let x = 0; x < 7; x++) data.set(x < 4 ? [0, 0, 0, 255] : [255, 255, 255, 255], (y * W + x) * 4);
  if (dark) for (let y = 4; y < 16; y++) for (let x = 4; x < 36; x++) data.set([0, 0, 0, 255], (y * W + x) * 4);
  return { data, width: W, height: H, scale: 1 };
}

const REGION = { x: 0, y: 0, width: W, height: H };

/** `drawsOn`: which of the tests puts something on the screen. */
function ports(plan: Partial<PixelPlan> = {}, drawsOn: ('set' | 'probe' | 'drawn' | 'frame')[] = [], opts: { markerShows?: boolean; applies?: boolean } = {}) {
  const markerShows = opts.markerShows ?? true;
  const calls: string[] = [];
  let active: string | null = null;
  const p: PixelPorts = {
    prepare: vi.fn(async () => {
      calls.push('prepare');
      return { region: REGION, mode: 'hide' as const, frame: false, canary: 6, ...plan };
    }),
    setHidden: vi.fn(async (hidden: boolean, scope = 'set') => {
      calls.push(hidden ? `hide:${scope}` : 'show');
      active = hidden ? scope : null;
      return !hidden || opts.applies !== false;
    }),
    setProbe: vi.fn(async (on: boolean) => {
      calls.push(on ? 'probe' : 'unprobe');
      active = on ? 'probe' : null;
      return !on || opts.applies !== false;
    }),
    finish: vi.fn(async () => void calls.push('finish')),
    capture: vi.fn(async () => {
      calls.push('capture');
      // The block is on the screen from the start when something can hide it; a probe puts it there when the probe shows.
      const base = drawsOn.some((d) => d !== 'probe');
      const marker = active != null && markerShows;
      if (active === 'probe') return shot(drawsOn.includes('probe') ? true : base, marker);
      return shot(active && drawsOn.includes(active as never) ? false : base, marker);
    }),
  };
  return { p, calls };
}

describe('pixelVisibility', () => {
  it('captures twice as it is, once hidden, and restores in between and at the end', async () => {
    const { p, calls } = ports({}, ['set']);
    expect(await pixelVisibility(p)).toBe('visible');
    expect(calls).toEqual(['prepare', 'capture', 'capture', 'hide:set', 'capture', 'show', 'finish']);
  });

  it('says hidden when hiding changes nothing', async () => {
    const { p } = ports();
    expect(await pixelVisibility(p)).toBe('hidden');
  });

  it('is unknown, and takes no picture, when there is no region', async () => {
    const { p } = ports();
    (p.prepare as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    expect(await pixelVisibility(p)).toBe('unknown');
    expect(p.capture).not.toHaveBeenCalled();
    expect(p.finish).toHaveBeenCalled();
  });

  it('shows the elements again and finishes when the capture of the hidden state fails', async () => {
    const { p, calls } = ports();
    let n = 0;
    (p.capture as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      if (++n === 3) throw new Error('detached');
      return shot(true);
    });
    expect(await pixelVisibility(p)).toBe('unknown');
    expect(calls).toContain('show');
    expect(calls.at(-1)).toBe('finish');
  });

  describe('a text field is probed with a typed value, not hidden', () => {
    it('visible when the probe text shows, and nothing is hidden', async () => {
      const { p, calls } = ports({ mode: 'probe' }, ['probe']);
      expect(await pixelVisibility(p)).toBe('visible');
      expect(calls).toEqual(['prepare', 'capture', 'capture', 'probe', 'capture', 'unprobe', 'finish']);
    });

    it('hidden when the probe text shows nothing (white on white, covered, tiny)', async () => {
      const { p, calls } = ports({ mode: 'probe' });
      expect(await pixelVisibility(p)).toBe('hidden');
      expect(calls).not.toContain('hide:set');
    });

    it('puts the value back when the capture fails', async () => {
      const { p, calls } = ports({ mode: 'probe' }, ['probe']);
      let n = 0;
      (p.capture as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        if (++n === 3) throw new Error('detached');
        return shot(false);
      });
      expect(await pixelVisibility(p)).toBe('unknown');
      expect(calls).toContain('unprobe');
    });

    it('falls back to what is drawn under the field, then to its frame, only while the answer is hidden', async () => {
      const a = ports({ mode: 'probe', drawn: true, frame: true }, ['drawn']);
      expect(await pixelVisibility(a.p)).toBe('visible');
      expect(a.calls.filter((c) => c.startsWith('hide'))).toEqual(['hide:drawn']);

      const b = ports({ mode: 'probe', drawn: true, frame: true }, ['frame']);
      expect(await pixelVisibility(b.p)).toBe('visible');
      expect(b.calls.filter((c) => c.startsWith('hide'))).toEqual(['hide:drawn', 'hide:frame']);

      const c = ports({ mode: 'probe', drawn: true, frame: true });
      expect(await pixelVisibility(c.p)).toBe('hidden');
    });
  });

  describe('frame fallback for other controls', () => {
    it('is tried when hiding the control changes nothing, and decides', async () => {
      const { p, calls } = ports({ frame: true }, ['frame']);
      expect(await pixelVisibility(p)).toBe('visible');
      expect(calls.filter((c) => c.startsWith('hide'))).toEqual(['hide:set', 'hide:frame']);
    });

    it('is not tried when the first answer is visible', async () => {
      const { p, calls } = ports({ frame: true }, ['set', 'frame']);
      expect(await pixelVisibility(p)).toBe('visible');
      expect(calls).not.toContain('hide:frame');
    });

    it('stays hidden when the frame shows nothing either', async () => {
      const { p } = ports({ frame: true });
      expect(await pixelVisibility(p)).toBe('hidden');
    });
  });

  describe('only answers hidden when its change reached the picture', () => {
    it('is unknown, with no picture, when the change was not applied', async () => {
      const { p, calls } = ports({ mode: 'probe' }, [], { applies: false });
      expect(await pixelVisibility(p)).toBe('unknown');
      expect(calls.filter((c) => c === 'capture')).toHaveLength(2);
      expect(calls.at(-1)).toBe('finish');
    });

    it('is unknown when the marker is not in the picture, after one more capture a little later', async () => {
      const { p, calls } = ports({}, [], { markerShows: false });
      expect(await pixelVisibility(p)).toBe('unknown');
      // A1, A2, B and the one retry.
      expect(calls.filter((c) => c === 'capture')).toHaveLength(4);
      expect(calls).toContain('show');
    });

    it('goes on when the marker shows up in the retry (a stale frame)', async () => {
      const { p } = ports({}, ['set']);
      let n = 0;
      const real = (p.capture as ReturnType<typeof vi.fn>).getMockImplementation() as (r: unknown) => Promise<RawPixels & { scale: number }>;
      (p.capture as ReturnType<typeof vi.fn>).mockImplementation(async (r: unknown) => {
        n++;
        // The third capture (the first of the changed state) is a stale copy of the untouched picture.
        return n === 3 ? shot(true) : real(r);
      });
      expect(await pixelVisibility(p)).toBe('visible');
    });

    it('does not count the marker as a change: a control that changes nothing stays hidden with it in the picture', async () => {
      const { p } = ports();
      expect(await pixelVisibility(p)).toBe('hidden');
    });

    it('takes no marker check when the plan has none', async () => {
      const { p } = ports({ canary: undefined }, [], { markerShows: false });
      expect(await pixelVisibility(p)).toBe('hidden');
    });
  });
});
