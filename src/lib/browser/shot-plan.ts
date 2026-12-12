/**
 * The screenshot tool's whole-page modes, as pure arithmetic: which parts were asked for, how a
 * page is cut into screen-height parts, how small the overview is drawn, and the text that goes
 * with the images.
 */

export const SHOT = {
  /** Page height captured at most, in screens; the rest is cut and the result says so. */
  maxScreens: 30,
  /** Long side of the overview image at most (px). */
  overviewMaxSide: 1568,
  /** Parts returned per call at most. */
  partsPerCall: 3,
  /** A page of more parts than this gets its bands laid out in columns. */
  columnAfter: 6,
  /** Narrowest band worth reading in a column layout (px); a page narrower than twice this may go to half its width. */
  minBandWidth: 250,
  /** Space between columns (px). */
  columnGap: 8,
} as const;

export type ShotRequest =
  | { kind: 'viewport' }
  /** `page`: which overview image, 1-based, when one cannot hold every band readably. */
  | { kind: 'overview'; page: number }
  /** `dropped`: part numbers asked for beyond partsPerCall, left for another call. */
  | { kind: 'parts'; parts: number[]; dropped: number[] }
  | { kind: 'error'; message: string };

const isTrue = (v: unknown) => v === true || v === 'true';

/** A part number as a model sends it (2, "2"), or NaN. */
function partNumber(v: unknown): number {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isInteger(n) ? n : NaN;
}

/** What a screenshot call asks for: the visible part (as always), the overview, or some parts. */
export function screenshotRequest(args: Record<string, unknown>): ShotRequest {
  const raw = [...(args.part !== undefined ? [args.part] : []), ...(Array.isArray(args.parts) ? args.parts : args.parts !== undefined ? [args.parts] : [])];
  const page = args.overview_page === undefined ? 1 : partNumber(args.overview_page);
  const overview = isTrue(args.overview) || args.overview_page !== undefined;
  if (overview && raw.length) return { kind: 'error', message: 'screenshot takes either overview: true or part/parts, not both. Take the overview first, then ask for the parts you want to read.' };
  if (!(page >= 1)) return { kind: 'error', message: 'overview_page starts at 1, e.g. overview: true, overview_page: 2. The first overview says how many there are.' };
  if (overview) return { kind: 'overview', page };
  if (!raw.length) return { kind: 'viewport' };
  const numbers = raw.map(partNumber);
  if (numbers.some((n) => !(n >= 1))) return { kind: 'error', message: 'screenshot part numbers start at 1, e.g. part: 2 or parts: [1, 3]. Take screenshot with overview: true to see how many parts the page has.' };
  const unique = [...new Set(numbers)];
  return { kind: 'parts', parts: unique.slice(0, SHOT.partsPerCall), dropped: unique.slice(SHOT.partsPerCall) };
}

export interface PartPlan {
  parts: number;
  /** Height of the page that is captured: the page's, or maxScreens screens when it is taller. */
  capturedHeight: number;
  pageHeight: number;
  viewHeight: number;
  /** The page is taller than what is captured. */
  cut: boolean;
}

/** The page cut into parts one screen high, at most maxScreens of them. */
export function planParts(p: { pageHeight: number; viewHeight: number; maxScreens?: number }): PartPlan {
  const viewHeight = Math.max(1, Math.round(p.viewHeight));
  const pageHeight = Math.max(0, Math.round(p.pageHeight));
  const cap = viewHeight * (p.maxScreens ?? SHOT.maxScreens);
  const capturedHeight = pageHeight > 0 ? Math.min(pageHeight, cap) : viewHeight;
  return { parts: Math.max(1, Math.ceil(capturedHeight / viewHeight)), capturedHeight, pageHeight, viewHeight, cut: pageHeight > cap };
}

/** Where part n (1-based) lies on the page, in CSS px. */
export function partRange(plan: PartPlan, n: number): { top: number; height: number } {
  const top = (n - 1) * plan.viewHeight;
  return { top, height: Math.max(0, Math.min(plan.viewHeight, plan.capturedHeight - top)) };
}

/** The overview's size: the captured page scaled down so its long side is at most maxSide, never up. */
export function overviewSize(width: number, height: number, maxSide: number = SHOT.overviewMaxSide): { width: number; height: number; scale: number } {
  const scale = Math.min(1, maxSide / Math.max(width, height, 1));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), scale };
}

export interface Band {
  n: number;
  /** Top and height in overview pixels. */
  y: number;
  height: number;
}

/** One band per part, placed in overview pixels. */
export function bandLabels(plan: PartPlan, scale: number): Band[] {
  return Array.from({ length: plan.parts }, (_, i) => {
    const r = partRange(plan, i + 1);
    return { n: i + 1, y: Math.round(r.top * scale), height: Math.round(r.height * scale) };
  });
}

export interface OverviewLayout {
  columns: number;
  /** Bands one above the other in each column. */
  rows: number;
  /** Width and full height of one band in overview pixels. */
  bandWidth: number;
  bandHeight: number;
  scale: number;
  /** Size of one overview image. */
  width: number;
  height: number;
  /** Bands per overview image, and how many images it takes to show every band. */
  perPage: number;
  pages: number;
}

interface LayoutInput {
  pageWidth: number;
  viewHeight: number;
  parts: number;
  maxSide?: number;
}

/** The layout with `columns` columns of `rows` bands, scaled to fit maxSide and never up. */
function layoutFor(columns: number, rows: number, w: number, v: number, maxSide: number, parts: number): OverviewLayout {
  const gaps = (columns - 1) * SHOT.columnGap;
  const scale = Math.min(1, (maxSide - gaps) / (columns * w), maxSide / (rows * v));
  const bandWidth = Math.max(1, Math.floor(w * scale));
  const bandHeight = Math.max(1, Math.floor(v * scale));
  const perPage = columns * rows;
  return { columns, rows, bandWidth, bandHeight, scale, width: columns * bandWidth + gaps, height: rows * bandHeight, perPage, pages: Math.max(1, Math.ceil(parts / perPage)) };
}

/**
 * How the overview shows the bands: one column for a short page (the page scaled as one piece);
 * for a longer one, the column count that leaves each band widest, all within maxSide; when even
 * that leaves bands narrower than minBandWidth, bands at that width over several overview images.
 */
export function overviewLayout(input: LayoutInput): OverviewLayout {
  const w = Math.max(1, Math.round(input.pageWidth));
  const v = Math.max(1, Math.round(input.viewHeight));
  const parts = Math.max(1, input.parts);
  const maxSide = input.maxSide ?? SHOT.overviewMaxSide;
  if (parts <= SHOT.columnAfter) return layoutFor(1, parts, w, v, maxSide, parts);
  const options = Array.from({ length: parts }, (_, i) => layoutFor(i + 1, Math.ceil(parts / (i + 1)), w, v, maxSide, parts));
  const best = options.reduce((a, b) => (b.bandWidth > a.bandWidth ? b : a));
  // A narrow (phone) page is still readable at half its width.
  const wanted = Math.min(SHOT.minBandWidth, Math.ceil(w / 2));
  if (best.bandWidth >= wanted) return best;
  // Bands at the narrowest readable width, as many per image as fit.
  const scale = wanted / w;
  const columns = Math.max(1, Math.floor((maxSide + SHOT.columnGap) / (wanted + SHOT.columnGap)));
  const rows = Math.max(1, Math.floor(maxSide / Math.max(1, v * scale)));
  return layoutFor(columns, rows, w, v, Math.max(maxSide, wanted), parts);
}

export interface Placement {
  n: number;
  /** Where the band goes on the overview image (px). */
  x: number;
  y: number;
  width: number;
  /** Height on the overview image (px): shorter for a short last part. */
  drawHeight: number;
  /** The part's top and height on the page (CSS px). */
  top: number;
  height: number;
}

/** The bands of one overview image (1-based `page`), top to bottom in each column, then the next column. */
export function overviewPlacements(plan: PartPlan, layout: OverviewLayout, page: number): Placement[] {
  const first = (page - 1) * layout.perPage + 1;
  const last = Math.min(plan.parts, first + layout.perPage - 1);
  if (page < 1 || first > plan.parts) return [];
  return Array.from({ length: last - first + 1 }, (_, i) => {
    const r = partRange(plan, first + i);
    const col = Math.floor(i / layout.rows);
    const row = i % layout.rows;
    return {
      n: first + i,
      x: col * (layout.bandWidth + SHOT.columnGap),
      y: row * layout.bandHeight,
      width: layout.bandWidth,
      drawHeight: Math.max(1, Math.round(r.height * layout.scale)),
      top: r.top,
      height: r.height,
    };
  });
}

/** The overview's size for the bands of one image: the full grid, or less when the last image has fewer bands. */
export function overviewImageSize(layout: OverviewLayout, placed: readonly Placement[]): { width: number; height: number } {
  if (!placed.length) return { width: layout.width, height: layout.height };
  return {
    width: Math.max(...placed.map((p) => p.x + p.width)),
    height: Math.max(...placed.map((p) => p.y + p.drawHeight)),
  };
}

const cutNote = (plan: PartPlan) => (plan.cut ? ` Only the first ${plan.capturedHeight} px (${SHOT.maxScreens} screens) are captured; the rest of the page is cut.` : '');

/** The text that goes with the images; `shown` lists the parts attached. */
function overviewText(req: Extract<ShotRequest, { kind: 'overview' }>, plan: PartPlan, page: string, layout?: OverviewLayout): string {
  const readParts = `Take screenshot with part: n (or parts: [n, …], at most ${SHOT.partsPerCall}) to read a part at full scale.`;
  if (!layout || layout.columns === 1) return `Overview attached: the whole page scaled down, with numbered bands, one per part. ${page} ${readParts}`;
  if (req.page > layout.pages) return `There is no overview_page ${req.page}: the overview of this page takes ${layout.pages} image${layout.pages === 1 ? '' : 's'}. ${page}`;
  const first = (req.page - 1) * layout.perPage + 1;
  const last = Math.min(plan.parts, first + layout.perPage - 1);
  const which = layout.pages > 1 ? ` Overview image ${req.page} of ${layout.pages}: parts ${first}–${last}.` : '';
  const next = req.page < layout.pages ? ` Take screenshot with overview: true, overview_page: ${req.page + 1} for the next parts.` : '';
  return `Overview attached: the page's screen-height bands laid out in ${layout.columns} columns, read top to bottom, then the next column; each band is numbered with its part number.${which} ${page} ${readParts}${next}`;
}

export function shotText(req: Extract<ShotRequest, { kind: 'overview' | 'parts' }>, plan: PartPlan, shown: readonly number[], layout?: OverviewLayout): string {
  const page = `The page is ${plan.pageHeight} px high: ${plan.parts} part${plan.parts === 1 ? '' : 's'} of one screen (${plan.viewHeight} px) each.${cutNote(plan)}`;
  if (req.kind === 'overview') return overviewText(req, plan, page, layout);
  const lines = shown.map((n) => {
    const r = partRange(plan, n);
    return `Part ${n} of ${plan.parts} (y ${r.top}–${r.top + r.height} px) attached.`;
  });
  const missing = req.parts.filter((n) => !shown.includes(n));
  if (missing.length) lines.push(`Left out: ${missing.join(', ')} — no such part (the page has ${plan.parts}).`);
  if (req.dropped.length) lines.push(`Left out: ${req.dropped.join(', ')} — at most ${SHOT.partsPerCall} parts per call; ask for them in another call.`);
  return [page, ...lines].join('\n');
}
