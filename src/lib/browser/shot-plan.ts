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
} as const;

export type ShotRequest =
  | { kind: 'viewport' }
  | { kind: 'overview' }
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
  const overview = isTrue(args.overview);
  if (overview && raw.length) return { kind: 'error', message: 'screenshot takes either overview: true or part/parts, not both. Take the overview first, then ask for the parts you want to read.' };
  if (overview) return { kind: 'overview' };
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

const cutNote = (plan: PartPlan) => (plan.cut ? ` Only the first ${plan.capturedHeight} px (${SHOT.maxScreens} screens) are captured; the rest of the page is cut.` : '');

/** The text that goes with the images; `shown` lists the parts attached. */
export function shotText(req: Extract<ShotRequest, { kind: 'overview' | 'parts' }>, plan: PartPlan, shown: readonly number[]): string {
  const page = `The page is ${plan.pageHeight} px high: ${plan.parts} part${plan.parts === 1 ? '' : 's'} of one screen (${plan.viewHeight} px) each.${cutNote(plan)}`;
  if (req.kind === 'overview') {
    return `Overview attached: the whole page scaled down, with numbered bands, one per part. ${page} Take screenshot with part: n (or parts: [n, …], at most ${SHOT.partsPerCall}) to read a part at full scale.`;
  }
  const lines = shown.map((n) => {
    const r = partRange(plan, n);
    return `Part ${n} of ${plan.parts} (y ${r.top}–${r.top + r.height} px) attached.`;
  });
  const missing = req.parts.filter((n) => !shown.includes(n));
  if (missing.length) lines.push(`Left out: ${missing.join(', ')} — no such part (the page has ${plan.parts}).`);
  if (req.dropped.length) lines.push(`Left out: ${req.dropped.join(', ')} — at most ${SHOT.partsPerCall} parts per call; ask for them in another call.`);
  return [page, ...lines].join('\n');
}
