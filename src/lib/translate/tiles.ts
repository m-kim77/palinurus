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
 * The colour just outside a box (median of a ring of pixels) and a readable
 * text colour on it, so the overlay blends into the speech bubble. data is RGBA.
 */
export function sampleColors(data: Uint8ClampedArray, width: number, height: number, box: ImageItem['box']): { bg: string; fg: string } {
  const pad = Math.max(2, Math.round(Math.min(width, height) * 0.006));
  const x0 = Math.max(0, Math.floor(box[0] * width) - pad);
  const y0 = Math.max(0, Math.floor(box[1] * height) - pad);
  const x1 = Math.min(width - 1, Math.ceil(box[2] * width) + pad);
  const y1 = Math.min(height - 1, Math.ceil(box[3] * height) + pad);
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  const take = (x: number, y: number) => {
    const i = (y * width + x) * 4;
    rs.push(data[i]);
    gs.push(data[i + 1]);
    bs.push(data[i + 2]);
  };
  const stepX = Math.max(1, Math.floor((x1 - x0) / 40));
  const stepY = Math.max(1, Math.floor((y1 - y0) / 40));
  for (let x = x0; x <= x1; x += stepX) {
    take(x, y0);
    take(x, y1);
  }
  for (let y = y0; y <= y1; y += stepY) {
    take(x0, y);
    take(x1, y);
  }
  const median = (a: number[]) => {
    const s = [...a].sort((p, q) => p - q);
    return s[Math.floor(s.length / 2)] ?? 255;
  };
  const r = median(rs);
  const g = median(gs);
  const b = median(bs);
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  const hex = (n: number) => n.toString(16).padStart(2, '0');
  return { bg: `#${hex(r)}${hex(g)}${hex(b)}`, fg: lum > 0.55 ? '#111111' : '#ffffff' };
}

/** The scale that fits a width×height image inside maxSide on its longest side (never enlarges). */
export function fitScale(width: number, height: number, maxSide: number): number {
  const long = Math.max(width, height);
  return long > maxSide ? maxSide / long : 1;
}
