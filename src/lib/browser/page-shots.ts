/**
 * screenshot's whole-page modes: the overview and the screen-height parts. Captured through the
 * debugger beyond the viewport, so the user's view does not move; when that cannot work (the page
 * scrolls inside a container) or fails, the page is scrolled to each part and put back after.
 */
import type { ScrollState } from '../read/injected-read';
import type { ShotMetrics } from './injected-shot';
import { overviewImageSize, overviewLayout, overviewPlacements, partRange, planParts, shotText, type OverviewLayout, type PartPlan, type Placement, type ShotRequest } from './shot-plan';
import type { OverviewPiece } from './overview-render';

/** A region of the page in CSS px, as Page.captureScreenshot takes it. */
export interface Clip {
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
}

/** What the whole-page modes need from the tab; BrowserController provides it. */
export interface ShotPort {
  /** Picks the scroller and measures it and where it sits. */
  measure(): Promise<{ state: ScrollState; metrics: ShotMetrics }>;
  /** A JPEG (base64) of the clip; `beyond`: render it even where it is outside the viewport. */
  capture(clip: Clip, beyond: boolean): Promise<string>;
  scrollTo(y: number): Promise<ScrollState>;
  hideTopFixed(hide: boolean): Promise<void>;
  pause(ms: number): Promise<void>;
  renderOverview(pieces: readonly OverviewPiece[], size: { width: number; height: number }, placed: readonly Placement[]): Promise<string>;
}

export interface PageShots {
  text: string;
  images: string[];
  error?: boolean;
  /** How the pieces were taken, for tests and the record. */
  method?: 'debugger' | 'scrolling';
}

/** Pause after scrolling to a part for the page to render it (lazy images, virtualized rows). */
const SCROLL_PAUSE_MS = 250;

const jpeg = (base64: string) => `data:image/jpeg;base64,${base64}`;

type WholePage = Extract<ShotRequest, { kind: 'overview' | 'parts' }>;

interface Job {
  port: ShotPort;
  req: WholePage;
  plan: PartPlan;
  metrics: ShotMetrics;
  /** Parts to capture: the bands of the overview image asked for. */
  parts: number[];
  /** The overview's layout and the bands of the image asked for. */
  layout: OverviewLayout;
  placed: Placement[];
}

async function viaDebugger(j: Job): Promise<string[]> {
  const width = j.metrics.width;
  if (j.req.kind === 'overview') {
    // One capture of the image's bands, cut into its columns when drawn.
    const top = j.placed[0].top;
    const last = j.placed[j.placed.length - 1];
    const height = last.top + last.height - top;
    const data = await j.port.capture({ x: 0, y: top, width, height, scale: j.layout.scale }, true);
    return [await j.port.renderOverview([{ data, top, height }], overviewImageSize(j.layout, j.placed), j.placed)];
  }
  const out: string[] = [];
  for (const n of j.parts) {
    const r = partRange(j.plan, n);
    out.push(jpeg(await j.port.capture({ x: 0, y: r.top, width, height: r.height, scale: 1 }, true)));
  }
  return out;
}

/** Scrolls to part n and captures what of it is in view; the page's own scroll position is clamped at the end. */
async function capturePart(j: Job, n: number, scale: number): Promise<OverviewPiece> {
  const r = partRange(j.plan, n);
  const s = await j.port.scrollTo(r.top);
  await j.port.pause(SCROLL_PAUSE_MS);
  const offset = Math.max(0, r.top - s.top);
  const height = Math.max(1, Math.min(r.height, j.metrics.height - offset));
  // Capture clips are in document coordinates: the window's scroll position counts.
  const scrollY = j.metrics.windowScrolls ? s.top : j.metrics.scrollY;
  const data = await j.port.capture({ x: j.metrics.x + j.metrics.scrollX, y: j.metrics.y + scrollY + offset, width: j.metrics.width, height, scale }, false);
  return { data, top: r.top, height };
}

async function viaScrolling(j: Job, startTop: number): Promise<string[]> {
  const scale = j.req.kind === 'overview' ? j.layout.scale : 1;
  const shots: OverviewPiece[] = [];
  let hidden = false;
  try {
    for (const n of j.parts) {
      // A header stuck to the top is shown once, in the first part, not in every part.
      if (n > 1 && !hidden) {
        // Marked first: a call that fails halfway may have hidden some, and the finally shows them again.
        hidden = true;
        await j.port.hideTopFixed(true);
      }
      if (n === 1 && hidden) {
        await j.port.hideTopFixed(false);
        hidden = false;
      }
      shots.push(await capturePart(j, n, scale));
    }
  } finally {
    if (hidden) await j.port.hideTopFixed(false).catch(() => {});
    await j.port.scrollTo(startTop).catch(() => undefined);
  }
  if (j.req.kind !== 'overview') return shots.map((s) => jpeg(s.data));
  return [await j.port.renderOverview(shots, overviewImageSize(j.layout, j.placed), j.placed)];
}

/** The overview or the parts asked for, with the text naming them. */
export async function pageShots(port: ShotPort, req: WholePage): Promise<PageShots> {
  const { state, metrics } = await port.measure();
  const plan = planParts({ pageHeight: state.height, viewHeight: state.client });
  const layout = overviewLayout({ pageWidth: metrics.width, viewHeight: plan.viewHeight, parts: plan.parts });
  const placed = req.kind === 'overview' ? overviewPlacements(plan, layout, req.page) : [];
  const parts = req.kind === 'overview' ? placed.map((p) => p.n) : req.parts.filter((n) => n <= plan.parts);
  const text = shotText(req, plan, parts, layout);
  if (!parts.length) return { text, images: [], error: true };
  const job: Job = { port, req, plan, metrics, parts, layout, placed };
  if (metrics.windowScrolls) {
    try {
      return { text, images: await viaDebugger(job), method: 'debugger' };
    } catch {
      // Some pages refuse a capture beyond the viewport: scrolling still works.
    }
  }
  return { text, images: await viaScrolling(job, state.top), method: 'scrolling' };
}
