/**
 * One picture of every form field a person cannot see: where each sits on the page and what it says.
 * A plain screenshot shows nothing there (1px or transparent), so each field gets a crop of the real
 * page around it with an outline drawn on the picture (not on the page), next to its texts.
 */
import type { HiddenItem } from './injected-snapshot';
import type { Clip } from './page-shots';
import { canvasMeasure, renderSummary } from './hidden-summary-draw';
import { summaryLayout, type Measure, type SummaryLayout } from './hidden-summary-layout';

/** What the picture needs from the tab; BrowserController provides it. */
export interface SummaryPort {
  pageSize(): Promise<{ width: number; height: number }>;
  /** A PNG (base64) per clip, in page coordinates and in order; undefined for one that could not be captured. A refusal to capture at all (a CAPTCHA, secrets that could not be hidden) rejects. */
  captureClips(clips: readonly Clip[]): Promise<(string | undefined)[]>;
}

export interface SummaryInput {
  /** The site as the extension read it from the tab's address. */
  origin: string;
  path: string;
  items: readonly HiddenItem[];
  more: number;
  mask?: (s: string) => string;
  now?: Date;
}

export interface SummaryPicture {
  dataUrl: string;
  /** In CSS px (the picture itself is `scale` times larger). */
  width: number;
  height: number;
  scale: number;
  /** Hidden fields on the page, listed or not. */
  count: number;
}

export interface SummaryDeps {
  measure?: Measure;
  render?: (layout: SummaryLayout, crops: readonly (string | undefined)[], scale: number) => Promise<string>;
  scale?: number;
}

const MAX_SCALE = 2;
const MAX_PIXELS = 8_000_000;
const pad2 = (n: number) => String(n).padStart(2, '0');

/** The device scale up to 2, lowered when the picture would pass the pixel cap (so the PNG stays within the capture size limit). */
export function outputScale(width: number, height: number, deviceRatio: number): number {
  const wanted = Math.min(MAX_SCALE, Math.max(1, deviceRatio || 1));
  return Math.min(wanted, Math.sqrt(MAX_PIXELS / (width * height)));
}

const stamp = (d: Date) => `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}`;
const clockText = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;

/** palinurus-hidden-<host>-<yyyymmdd-hhmm>.png */
export function summaryFileName(origin: string, now: Date): string {
  let host = 'page';
  try {
    host = new URL(origin).hostname.replace(/[^\w.-]+/g, '_') || 'page';
  } catch {
    // Not an address: the name says "page".
  }
  return `palinurus-hidden-${host}-${stamp(now)}.png`;
}

const clipKey = (c: Clip) => `${c.x},${c.y},${c.width},${c.height}`;

export async function buildHiddenSummary(input: SummaryInput, port: SummaryPort, deps: SummaryDeps = {}): Promise<SummaryPicture> {
  const now = input.now ?? new Date();
  const page = await port.pageSize();
  const layout = summaryLayout(input.items, { origin: input.origin, path: input.path, more: input.more, capturedAt: clockText(now), page, measure: deps.measure ?? canvasMeasure(), mask: input.mask });
  const scale = deps.scale ?? outputScale(layout.width, layout.height, globalThis.devicePixelRatio);
  // Rows whose crops are the same rectangle share one capture.
  const wanted = layout.rows.map((r) => ({ x: r.crop.left, y: r.crop.top, width: r.crop.width, height: r.crop.height, scale }));
  const unique = [...new Map(wanted.map((c) => [clipKey(c), c])).values()];
  const captured = await port.captureClips(unique);
  const byKey = new Map(unique.map((c, i) => [clipKey(c), captured[i]]));
  const crops = wanted.map((c) => byKey.get(clipKey(c)));
  const dataUrl = await (deps.render ?? renderSummary)(layout, crops, scale);
  return { dataUrl, width: layout.width, height: layout.height, scale, count: input.items.length + input.more };
}
