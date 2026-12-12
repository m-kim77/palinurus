/**
 * The page text of every frame, cross-origin ones included: each frame reports its own text and the
 * same-origin frames it can reach (injected-frames.ts, run in all frames); this joins the reports in
 * document order under a line naming each frame's origin.
 */

/** Frames nested this deep at most, this many frames at most, this much text of each. */
export const FRAME_TEXT = { maxDepth: 3, maxFrames: 20, charsPerFrame: 10_000 } as const;

export interface FrameEntry {
  /** Index among its parent's frames at each level, from the top page down; [] is the top page. */
  path: number[];
  url: string;
  text: string;
  /** The frame's viewport has no size. */
  zero?: boolean;
}

export interface FrameReport {
  entries: FrameEntry[];
  /** Paths (joined with ".") of child frames the reporting document shows hidden or at no size. */
  hidden: string[];
}

export interface StitchOptions {
  /** Why the site limit refuses this frame's address, or undefined when it may be read. */
  refusal?: (url: string) => string | undefined;
  /** Vault masking, applied to each frame's text before it is cut. */
  mask?: (s: string) => string;
}

const key = (path: number[]) => path.join('.');

function comparePaths(a: number[], b: number[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

/** The origin a frame is named by: scheme and host for web pages, about:blank / about:srcdoc as such, the bare scheme otherwise (a data: address can be long and carry anything). */
function originLabel(url: string): string {
  try {
    const u = new URL(url);
    if (/^https?:$/.test(u.protocol)) return u.origin;
    return u.protocol === 'about:' ? `about:${u.pathname.slice(0, 20)}` : u.protocol;
  } catch {
    return 'unknown';
  }
}

function hiddenByAncestor(path: number[], hidden: Set<string>): boolean {
  for (let n = 1; n <= path.length; n++) if (hidden.has(key(path.slice(0, n)))) return true;
  return false;
}

function frameBlock(e: FrameEntry, opts: StitchOptions): string | undefined {
  const label = originLabel(e.url);
  if (opts.refusal?.(e.url)) return `[frame: ${label} — not read: outside the site limit]`;
  const text = opts.mask ? opts.mask(e.text) : e.text;
  if (!text.trim()) return undefined;
  const max = FRAME_TEXT.charsPerFrame;
  const shown = text.length > max ? `${text.slice(0, max)}…(+${text.length - max} chars in this frame)` : text;
  return `[frame: ${label}]\n${shown}`;
}

/** The top page's text, then each visible frame's in document order; masked before anything is cut. */
export function stitchFrameTexts(reports: FrameReport[], opts: StitchOptions = {}): string {
  const byPath = new Map<string, FrameEntry>();
  for (const r of reports) for (const e of r.entries) if (!byPath.has(key(e.path))) byPath.set(key(e.path), e);
  const hidden = new Set(reports.flatMap((r) => r.hidden));
  const topEntry = byPath.get('');
  const frames = [...byPath.values()]
    .filter((e) => e.path.length > 0 && e.path.length <= FRAME_TEXT.maxDepth && !e.zero && !hiddenByAncestor(e.path, hidden))
    .sort((a, b) => comparePaths(a.path, b.path));
  const shown = frames.slice(0, FRAME_TEXT.maxFrames);
  const parts = [topEntry ? (opts.mask ? opts.mask(topEntry.text) : topEntry.text) : '', ...shown.map((e) => frameBlock(e, opts)).filter((b): b is string => !!b)];
  if (frames.length > shown.length) parts.push(`(${frames.length - shown.length} more frames not read)`);
  return parts.filter((p, i) => i > 0 || p).join('\n');
}
