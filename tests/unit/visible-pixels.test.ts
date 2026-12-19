import { describe, expect, it } from 'vitest';
import { canarySeen, comparePixels, type RawPixels } from '../../src/lib/browser/visible-pixels';

function canvas(w: number, h: number, bg = 255): RawPixels {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < data.length; i += 4) data.set([bg, bg, bg, 255], i);
  return { data, width: w, height: h };
}

function paint(p: RawPixels, x: number, y: number, w: number, h: number, value: number): RawPixels {
  const data = new Uint8ClampedArray(p.data);
  for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) data.set([value, value, value, 255], (j * p.width + i) * 4);
  return { ...p, data };
}

describe('comparePixels', () => {
  const white = canvas(80, 40);

  it('is hidden when hiding changed nothing', () => {
    expect(comparePixels(white, white, white).verdict).toBe('hidden');
  });

  it('is visible when a big dark block disappears', () => {
    const shown = paint(white, 10, 10, 30, 12, 0);
    const r = comparePixels(shown, shown, white);
    expect(r.verdict).toBe('visible');
    expect(r.changed).toBe(360);
    expect(r.box).toEqual({ width: 30, height: 12 });
  });

  it('is hidden for a 1px dot', () => {
    const shown = paint(white, 10, 10, 1, 1, 0);
    expect(comparePixels(shown, shown, white).verdict).toBe('hidden');
  });

  it('is hidden for pale text #f8f8f8 on white', () => {
    const shown = paint(white, 10, 10, 40, 12, 0xf8);
    expect(comparePixels(shown, shown, white).verdict).toBe('hidden');
  });

  it('is hidden for a long thin line (changed pixels, but no readable box)', () => {
    const shown = paint(white, 0, 10, 80, 2, 0);
    expect(comparePixels(shown, shown, white).verdict).toBe('hidden');
  });

  it('is visible for a pale border (#ddd) around an empty field', () => {
    let shown = paint(white, 5, 5, 60, 20, 0xdd);
    shown = paint(shown, 6, 6, 58, 18, 255);
    expect(comparePixels(shown, shown, white).verdict).toBe('visible');
  });

  it('is unknown when most of the region moves by itself', () => {
    const a1 = paint(white, 0, 0, 80, 30, 0);
    const a2 = white;
    expect(comparePixels(a1, a2, white).verdict).toBe('unknown');
  });

  it('leaves noise pixels out of the comparison', () => {
    // An animation next to the field changes in A1 vs A2 (and in B); only the block is a real difference.
    const noisyA1 = paint(white, 60, 0, 20, 10, 0);
    const a1 = paint(noisyA1, 5, 20, 20, 10, 0);
    const a2 = paint(white, 5, 20, 20, 10, 0);
    const r = comparePixels(a1, a2, white);
    expect(r.noise).toBe(200);
    expect(r.changed).toBe(200);
    expect(r.verdict).toBe('visible');
  });

  it('does not count a changing animation as the control being visible', () => {
    const a1 = paint(white, 60, 0, 12, 12, 0);
    const b = paint(white, 60, 0, 12, 12, 30);
    expect(comparePixels(a1, white, b).verdict).toBe('hidden');
  });

  it('scales the minimums with the device pixel ratio', () => {
    const big = canvas(160, 80);
    // 10x10 CSS px at 2x = 20x20 px = 400 changed: visible; 4x4 CSS px at 2x = 8x8: hidden.
    const a = paint(big, 10, 10, 20, 20, 0);
    expect(comparePixels(a, a, big, 2).verdict).toBe('visible');
    const c = paint(big, 10, 10, 8, 8, 0);
    expect(comparePixels(c, c, big, 2).verdict).toBe('hidden');
  });

  it('is unknown when the captures differ in size', () => {
    expect(comparePixels(white, canvas(10, 10), white).verdict).toBe('unknown');
  });

  it('is visible for a 12px native-looking checkbox (a pale border)', () => {
    let shown = paint(white, 10, 10, 13, 13, 0xbf);
    shown = paint(shown, 11, 11, 11, 11, 255);
    expect(comparePixels(shown, shown, white).verdict).toBe('visible');
  });

  it('is visible for a tall narrow icon (three dots) but not for a thin sideways strip', () => {
    let dots = white;
    for (const y of [4, 12, 20]) dots = paint(dots, 10, y, 4, 4, 0x40);
    expect(comparePixels(dots, dots, white).verdict).toBe('visible');
    const strip = paint(white, 10, 10, 30, 5, 0);
    expect(comparePixels(strip, strip, white).verdict).toBe('hidden');
    const sliver = paint(white, 10, 4, 2, 30, 0);
    expect(comparePixels(sliver, sliver, white).verdict).toBe('hidden');
  });

  it('counts a row of small password dots as readable only when asked to', () => {
    const row = paint(white, 5, 10, 60, 4, 0x20);
    expect(comparePixels(row, row, white).verdict).toBe('hidden');
    expect(comparePixels(row, row, white, 1, { dots: true }).verdict).toBe('visible');
    const flat = paint(white, 5, 10, 60, 2, 0x20);
    expect(comparePixels(flat, flat, white, 1, { dots: true }).verdict).toBe('hidden');
  });

  it('leaves the ignored box (our marker) out of the changed count', () => {
    const marked = paint(white, 0, 0, 7, 7, 0);
    expect(comparePixels(white, white, marked).verdict).toBe('visible');
    expect(comparePixels(white, white, marked, 1, { ignore: { x: 0, y: 0, width: 7, height: 7 } }).verdict).toBe('hidden');
  });

  describe('canarySeen', () => {
    const box = { x: 0, y: 0, width: 7, height: 7 };
    it('sees a marker that is in the later picture only', () => {
      let marked = paint(white, 0, 0, 4, 7, 0);
      marked = paint(marked, 4, 0, 3, 7, 255);
      expect(canarySeen(white, marked, box)).toBe(true);
    });
    it('does not when the pictures are the same, or of different sizes', () => {
      expect(canarySeen(white, white, box)).toBe(false);
      expect(canarySeen(white, canvas(10, 10), box)).toBe(false);
    });
    it('sees it on a dark background too (the white half shows)', () => {
      const dark = canvas(80, 40, 0);
      let marked = paint(dark, 0, 0, 4, 7, 0);
      marked = paint(marked, 4, 0, 3, 7, 255);
      expect(canarySeen(dark, marked, box)).toBe(true);
    });
  });
});
