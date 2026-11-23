// Geometry for image translation: splitting long images (webtoons) into
// pieces the model can read, mapping boxes back, de-duplicating the overlap,
// and picking overlay colors from the pixels around each box.
import type { ImageItem } from './prompt';

/** A piece of an image, in fractions of the whole image. */
export interface Region {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface Tile extends Region {
  /** The part of the tile this tile is responsible for; items centred outside it belong to a neighbour. */
  core: Region;
}

/**
 * Splits an image whose sides differ by more than maxRatio into overlapping
 * pieces of about pieceRatio (height:width for tall images). A 800×12000 webtoon
 * becomes ~11 pieces, so the model reads normal-sized panels and only the
 * pieces near the screen need to be sent.
 */
export function planTiles(width: number, height: number, opts: { maxRatio?: number; pieceRatio?: number; overlap?: number } = {}): Tile[] {
  const maxRatio = opts.maxRatio ?? 2;
  const pieceRatio = opts.pieceRatio ?? 1.4;
  const overlap = opts.overlap ?? 0.12;
  const whole: Tile = { x0: 0, y0: 0, x1: 1, y1: 1, core: { x0: 0, y0: 0, x1: 1, y1: 1 } };
  if (!width || !height) return [whole];
  const tall = height / width > maxRatio;
  const wide = width / height > maxRatio;
  if (!tall && !wide) return [whole];
  // Work along the long axis in fractions of it.
  const long = tall ? height : width;
  const short = tall ? width : height;
  const piece = Math.min(1, (short * pieceRatio) / long);
  const step = piece * (1 - overlap);
  const starts: number[] = [];
  for (let s = 0; s + piece < 1 - 1e-6; s += step) starts.push(s);
  // The last piece ends at the bottom; if it would nearly repeat the one before, move that one instead.
  if (starts.length > 1 && 1 - piece - starts[starts.length - 1] < step * 0.3) starts[starts.length - 1] = 1 - piece;
  else starts.push(1 - piece);
  const out: Tile[] = [];
  starts.forEach((s, i) => {
    const e = s + piece;
    // Core boundaries sit halfway through the overlap with each neighbour.
    const prevEnd = i > 0 ? starts[i - 1] + piece : 0;
    const nextStart = i < starts.length - 1 ? starts[i + 1] : 1;
    const c0 = i === 0 ? 0 : (s + prevEnd) / 2;
    const c1 = i === starts.length - 1 ? 1 : (nextStart + e) / 2;
    out.push(
      tall
        ? { x0: 0, x1: 1, y0: s, y1: e, core: { x0: 0, x1: 1, y0: c0, y1: c1 } }
        : { y0: 0, y1: 1, x0: s, x1: e, core: { y0: 0, y1: 1, x0: c0, x1: c1 } },
    );
  });
  return out;
}

/** Boxes from fractions of a region to fractions of the whole image. */
export function toImageSpace(items: ImageItem[], r: Region): ImageItem[] {
  const w = r.x1 - r.x0;
  const h = r.y1 - r.y0;
  return items.map((it) => ({
    ...it,
    box: [r.x0 + it.box[0] * w, r.y0 + it.box[1] * h, r.x0 + it.box[2] * w, r.y0 + it.box[3] * h],
  }));
}

/** Keeps the items whose centre lies in the tile's core (in image space). */
export function inCore(items: ImageItem[], core: Region): ImageItem[] {
  return items.filter((it) => {
    const cx = (it.box[0] + it.box[2]) / 2;
    const cy = (it.box[1] + it.box[3]) / 2;
    return cx >= core.x0 && cx <= core.x1 && cy >= core.y0 && cy <= core.y1;
  });
}

export function iou(a: ImageItem['box'], b: ImageItem['box']): number {
  const ix = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
  const iy = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  const inter = ix * iy;
  const area = (x: ImageItem['box']) => (x[2] - x[0]) * (x[3] - x[1]);
  const union = area(a) + area(b) - inter;
  return union > 0 ? inter / union : 0;
}

/** Adds items, dropping ones that mostly overlap an item already there (pieces and screen captures overlap). */
export function mergeItems(existing: ImageItem[], incoming: ImageItem[], threshold = 0.45): ImageItem[] {
  const out = [...existing];
  for (const it of incoming) {
    const covered = out.some((o) => {
      if (iou(o.box, it.box) > threshold) return true;
      // A box almost entirely inside another one is the same text read twice.
      const ix = Math.max(0, Math.min(o.box[2], it.box[2]) - Math.max(o.box[0], it.box[0]));
      const iy = Math.max(0, Math.min(o.box[3], it.box[3]) - Math.max(o.box[1], it.box[1]));
      const small = Math.min((o.box[2] - o.box[0]) * (o.box[3] - o.box[1]), (it.box[2] - it.box[0]) * (it.box[3] - it.box[1]));
      return small > 0 && (ix * iy) / small > 0.8;
    });
    if (!covered) out.push(it);
  }
  return out;
}

/**
 * How to paint the box for one piece of text: the colour behind the text (the
 * most common colour inside the box, since letters are thin strokes on it) and
 * a readable text colour. When the model's box encloses the whole speech
 * bubble, its corners fall outside the bubble; it is then drawn as an ellipse
 * just inside the bubble's outline. data is RGBA.
 */
export function boxStyle(data: Uint8ClampedArray, width: number, height: number, box: ImageItem['box']): { bg: string; fg: string; box: ImageItem['box']; round?: boolean } {
  const x0 = Math.max(0, Math.floor(box[0] * width));
  const y0 = Math.max(0, Math.floor(box[1] * height));
  const x1 = Math.min(width - 1, Math.ceil(box[2] * width));
  const y1 = Math.min(height - 1, Math.ceil(box[3] * height));
  const at = (x: number, y: number) => {
    const i = (Math.round(y) * width + Math.round(x)) * 4;
    return [data[i], data[i + 1], data[i + 2]];
  };
  const bins = new Map<number, { n: number; r: number; g: number; b: number }>();
  const N = 40;
  for (let gy = 0; gy < N; gy++) {
    for (let gx = 0; gx < N; gx++) {
      const [r, g, b] = at(x0 + ((gx + 0.5) * (x1 - x0)) / N, y0 + ((gy + 0.5) * (y1 - y0)) / N);
      const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      const bin = bins.get(key) ?? { n: 0, r: 0, g: 0, b: 0 };
      bin.n++;
      bin.r += r;
      bin.g += g;
      bin.b += b;
      bins.set(key, bin);
    }
  }
  let top = { n: 0, r: 255, g: 255, b: 255 };
  for (const bin of bins.values()) if (bin.n > top.n) top = bin;
  const n = Math.max(1, top.n);
  const bg = [Math.round(top.r / n), Math.round(top.g / n), Math.round(top.b / n)];
  const differs = (c: number[]) => Math.max(Math.abs(c[0] - bg[0]), Math.abs(c[1] - bg[1]), Math.abs(c[2] - bg[2])) > 14;
  // A box drawn around a round bubble has all four corners outside the bubble, while a
  // box around text on a sign or caption has the background colour in its corners.
  const ix = (x1 - x0) * 0.05;
  const iy = (y1 - y0) * 0.05;
  const corners = [at(x0 + ix, y0 + iy), at(x1 - ix, y0 + iy), at(x0 + ix, y1 - iy), at(x1 - ix, y1 - iy)];
  const round = corners.every(differs);
  const lum = (0.2126 * bg[0] + 0.7152 * bg[1] + 0.0722 * bg[2]) / 255;
  const hex = (v: number) => v.toString(16).padStart(2, '0');
  const colors = { bg: `#${hex(bg[0])}${hex(bg[1])}${hex(bg[2])}`, fg: lum > 0.55 ? '#111111' : '#ffffff' };
  // Vision models place boxes only roughly (Gemma 4 was off by up to 8% of a piece's height);
  // when the text sits in a closed bubble, use the bubble itself.
  const bubble = findBubble(data, width, height, box);
  if (bubble) {
    const [r, g, b] = bubble.color;
    const l = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    return { bg: `#${hex(r)}${hex(g)}${hex(b)}`, fg: l > 0.55 ? '#111111' : '#ffffff', box: bubble.box, round: bubble.round };
  }
  if (round) {
    // Cover the bubble with an ellipse just inside its outline (the outline stays visible,
    // the original letters don't), and write in the rectangle inside that ellipse.
    const dx = (box[2] - box[0]) * 0.04;
    const dy = (box[3] - box[1]) * 0.04;
    return { ...colors, box: [box[0] + dx, box[1] + dy, box[2] - dx, box[3] - dy], round: true };
  }
  return { ...colors, box };
}

/**
 * The speech bubble around a model's box. Each spot in the middle of the box
 * is flood-filled with pixels of its own colour, flowing around the letters
 * and stopping at the bubble's outline. A fill that reaches the edge of a
 * window around the box is open background (sky, a photo); one that stays
 * enclosed and is about bubble-sized is the bubble, and its bounds are the
 * bubble's inside. Returns null when no spot lies in a closed bubble.
 */
export function findBubble(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  box: ImageItem['box'],
): { box: ImageItem['box']; round: boolean; color: number[] } | null {
  const bx0 = box[0] * width;
  const by0 = box[1] * height;
  const bw = (box[2] - box[0]) * width;
  const bh = (box[3] - box[1]) * height;
  if (bw < 4 || bh < 4) return null;
  // The bubble may be much larger than a tight text box and a little off it: search a
  // window that reaches well past the box on every side (a flat box needs room above and below).
  const ex = Math.max(1.5 * bw, bh);
  const ey = Math.max(2 * bh, bw);
  const wx0 = Math.max(0, Math.floor(bx0 - ex));
  const wy0 = Math.max(0, Math.floor(by0 - ey));
  const wx1 = Math.min(width - 1, Math.ceil(bx0 + bw + ex));
  const wy1 = Math.min(height - 1, Math.ceil(by0 + bh + ey));
  const ww = wx1 - wx0 + 1;
  const wh = wy1 - wy0 + 1;
  const px = (k: number) => ((Math.floor(k / ww) + wy0) * width + (k % ww) + wx0) * 4;
  const comp = new Int32Array(ww * wh); // which fill a pixel belongs to (0 = none yet)
  const queue = new Int32Array(ww * wh);
  let best: { minX: number; maxX: number; minY: number; maxY: number; id: number; color: number[]; count: number } | null = null;
  let id = 0;
  const step = Math.max(1, Math.floor(Math.min(bw, bh) / 12));
  for (let sy = Math.floor(by0 + bh * 0.25); sy <= by0 + bh * 0.75; sy += step) {
    for (let sx = Math.floor(bx0 + bw * 0.25); sx <= bx0 + bw * 0.75; sx += step) {
      if (sx < wx0 || sx > wx1 || sy < wy0 || sy > wy1) continue;
      const seed = (sy - wy0) * ww + (sx - wx0);
      if (comp[seed]) continue;
      id++;
      const i0 = px(seed);
      const color = [data[i0], data[i0 + 1], data[i0 + 2]];
      const like = (k: number) => {
        const i = px(k);
        return Math.max(Math.abs(data[i] - color[0]), Math.abs(data[i + 1] - color[1]), Math.abs(data[i + 2] - color[2])) < 40;
      };
      let head = 0;
      let tail = 0;
      comp[seed] = id;
      queue[tail++] = seed;
      let open = false;
      let count = 0;
      let minX = ww;
      let maxX = 0;
      let minY = wh;
      let maxY = 0;
      while (head < tail) {
        const k = queue[head++];
        const x = k % ww;
        const y = (k - x) / ww;
        // Reaching the edge of the window (or of the picture): open background, not a bubble.
        if (x === 0 || y === 0 || x === ww - 1 || y === wh - 1) open = true;
        count++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (x + 1 < ww && !comp[k + 1] && like(k + 1)) (comp[k + 1] = id), (queue[tail++] = k + 1);
        if (x > 0 && !comp[k - 1] && like(k - 1)) (comp[k - 1] = id), (queue[tail++] = k - 1);
        if (y + 1 < wh && !comp[k + ww] && like(k + ww)) (comp[k + ww] = id), (queue[tail++] = k + ww);
        if (y > 0 && !comp[k - ww] && like(k - ww)) (comp[k - ww] = id), (queue[tail++] = k - ww);
      }
      if (open) continue;
      const rw = maxX - minX + 1;
      const rh = maxY - minY + 1;
      // A letter or the hole in an "o" is not the bubble, nor is a whole panel, nor the
      // outline itself (a thin ring: little of its bounds is filled).
      if (rw < bw * 0.5 || rh < bh * 0.5 || rw * rh > 8 * bw * bh || count < 0.4 * rw * rh) continue;
      if (!best || count > best.count) best = { minX, maxX, minY, maxY, id, color, count };
    }
  }
  if (!best) return null;
  const { minX, maxX, minY, maxY } = best;
  const rw = maxX - minX + 1;
  const rh = maxY - minY + 1;
  // Round or square: an ellipse leaves the corners of its bounds unfilled.
  const corner = (fx: number, fy: number) => comp[Math.round(minY + fy * (rh - 1)) * ww + Math.round(minX + fx * (rw - 1))] === best!.id;
  const filledCorners = [corner(0.06, 0.06), corner(0.94, 0.06), corner(0.06, 0.94), corner(0.94, 0.94)].filter(Boolean).length;
  const pad = 0.01;
  return {
    box: [
      (wx0 + minX) / width + pad * (rw / width),
      (wy0 + minY) / height + pad * (rh / height),
      (wx0 + maxX + 1) / width - pad * (rw / width),
      (wy0 + maxY + 1) / height - pad * (rh / height),
    ],
    round: filledCorners <= 1,
    color: best.color,
  };
}

/** The scale that fits a width×height image inside maxSide on its longest side (never enlarges). */
export function fitScale(width: number, height: number, maxSide: number): number {
  const long = Math.max(width, height);
  return long > maxSide ? maxSide / long : 1;
}
