// Is a form control visible to a person? Answered with real screen pixels, no AI and no OCR: the
// region is captured twice as it is (A1, A2: whatever differs between them is animation or noise)
// and once with the control, its labels and what is drawn for it hidden (B). If hiding them changes
// no readable amount of pixels, a person sees nothing of them.

/** A pixel changed strongly when some channel differs by at least this much (of 255). A pale #ddd border on white is 34; #f8f8f8 on white is 7. */
export const CHANGE_THRESHOLD = 30;
/** Differences between the two untouched captures from this much on are noise (animation, a caret) and are left out of the comparison. */
export const NOISE_THRESHOLD = 8;
/** Visible needs at least this many strongly changed pixels (at scale 1): a 12px native checkbox's pale border is about 30... */
export const MIN_CHANGED_PIXELS = 12;
/** ...spread over a box at least this many CSS px wide and tall: a dot is not something to read. */
export const MIN_BOX_PX = 6;
/** A tall narrow shape (an icon's dots or bars, a divider) is readable from this width on, when it is MIN_TALL_RATIO times as tall: text lines run sideways, so a thin sideways strip is not. */
export const MIN_NARROW_PX = 3;
export const MIN_TALL_RATIO = 3;
/** Password dots are only this tall at any font size where text would be MIN_BOX_PX: a field showing them is readable from this height on. */
export const MIN_DOT_HEIGHT_PX = 3;
/** More than this share of the region moving by itself means no comparison can be trusted. */
export const MAX_NOISE_SHARE = 0.5;

export type PixelVerdict = 'visible' | 'hidden' | 'unknown';

export interface PixelComparison {
  verdict: PixelVerdict;
  /** Strongly changed pixels that are not noise. */
  changed: number;
  /** Bounding box of those pixels, in captured pixels. */
  box: { width: number; height: number };
  noise: number;
}

export interface RawPixels {
  data: Uint8ClampedArray | Uint8Array;
  width: number;
  height: number;
}

function maxDiff(a: RawPixels['data'], b: RawPixels['data'], i: number): number {
  return Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]), Math.abs(a[i + 3] - b[i + 3]));
}

/**
 * Compares the untouched captures a1 and a2 with b (the same region, with the control hidden).
 * `scale` is captured pixels per CSS px (the screen's device pixel ratio).
 */
export function comparePixels(a1: RawPixels, a2: RawPixels, b: RawPixels, scale = 1, opts: { dots?: boolean } = {}): PixelComparison {
  const { width, height } = a1;
  const none = (verdict: PixelVerdict, noise = 0): PixelComparison => ({ verdict, changed: 0, box: { width: 0, height: 0 }, noise });
  const sameSize = [a2, b].every((p) => p.width === width && p.height === height);
  if (!sameSize || width * height === 0 || a1.data.length < width * height * 4) return none('unknown');
  let noise = 0;
  let changed = 0;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      if (maxDiff(a1.data, a2.data, i) >= NOISE_THRESHOLD) {
        noise++;
        continue;
      }
      if (maxDiff(a1.data, b.data, i) < CHANGE_THRESHOLD) continue;
      changed++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (noise > width * height * MAX_NOISE_SHARE) return none('unknown', noise);
  const box = changed ? { width: maxX - minX + 1, height: maxY - minY + 1 } : { width: 0, height: 0 };
  const s = Math.max(1, scale);
  const square = box.width >= MIN_BOX_PX * s && box.height >= MIN_BOX_PX * s;
  const tallNarrow = box.width >= MIN_NARROW_PX * s && box.height >= MIN_BOX_PX * MIN_TALL_RATIO * s;
  const dots = !!opts.dots && box.height >= MIN_DOT_HEIGHT_PX * s && box.width >= MIN_BOX_PX * s;
  const readable = changed >= MIN_CHANGED_PIXELS * s * s && (square || tallNarrow || dots);
  return { verdict: readable ? 'visible' : 'hidden', changed, box, noise };
}
