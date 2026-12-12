/**
 * The page text of every frame, cross-origin ones included: each frame reports its own text and the
 * same-origin frames it can reach (injected-frames.ts, run in all frames); this joins the reports in
 * document order under a line naming each frame's origin.
 */

/** Frames nested this deep at most, this many frames at most, this much text of each. */
export const FRAME_TEXT = { maxDepth: 3, maxFrames: 20, charsPerFrame: 10_000 } as const;

/** What a frame sends of its text at most (the top page sends all of it, for paging), and how many frames one document reports. Twice what is shown, so masking happens on more than is shown. */
export const FRAME_SEND = { chars: 20_000, entries: 60 } as const;

export interface FrameEntry {
  /** Index among its parent's frames at each level, from the top page down; [] is the top page. */
  path: number[];
  url: string;
  text: string;
  /** The length of the frame's text when the page sent only its start (frames other than the top page). */
  total?: number;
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

/** A page line that reads like a frame marker gets a backslash, so only the markers made here start with "[frame". */
const escapeMarkers = (text: string) => text.replace(/^(\s*)\[frame/gim, '$1\\[frame');

/** A frame's (or the top page's) own text: masked, then any marker look-alike escaped. */
const ownText = (text: string, mask?: (s: string) => string) => escapeMarkers(mask ? mask(text) : text);

function comparePaths(a: number[], b: number[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

/** The origin a frame is named by: scheme and host for web pages, about:blank / about:srcdoc as such, the bare scheme otherwise (a data: address can be long and carry anything). */
export function originLabel(url: string): string {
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

const isWeb = (url: string) => /^https?:/i.test(url);

type Verdict = 'ok' | 'refused' | 'unchecked';

/**
 * Whether the site limit lets a frame be read. A frame with no web address of its own (about:srcdoc,
 * blob:, data:, empty) is judged by the nearest frame above it that has one; a frame inside a refused
 * frame is refused too, and one whose frames above cannot all be seen is not read.
 */
function siteVerdicts(byPath: Map<string, FrameEntry>, refusal: (url: string) => string | undefined): (path: number[]) => Verdict {
  const memo = new Map<string, Verdict>();
  const verdict = (path: number[]): Verdict => {
    if (path.length === 0) return 'ok';
    const k = key(path);
    const known = memo.get(k);
    if (known) return known;
    const entry = byPath.get(k);
    const above = verdict(path.slice(0, -1));
    let v: Verdict;
    if (!entry || above === 'unchecked') v = 'unchecked';
    else if (above === 'refused') v = 'refused';
    else if (isWeb(entry.url)) v = refusal(entry.url) ? 'refused' : 'ok';
    else v = 'ok';
    memo.set(k, v);
    return v;
  };
  return verdict;
}

const NOT_READ: Record<Exclude<Verdict, 'ok'>, string> = {
  refused: 'outside the site limit',
  unchecked: 'its site could not be checked',
};

function frameBlock(e: FrameEntry, verdict: Verdict, mask?: (s: string) => string): string | undefined {
  const label = originLabel(e.url);
  if (verdict !== 'ok') return `[frame: ${label} — not read: ${NOT_READ[verdict]}]`;
  const text = ownText(e.text, mask);
  if (!text.trim()) return undefined;
  const max = FRAME_TEXT.charsPerFrame;
  const total = Math.max(e.total ?? 0, text.length);
  const shown = total > max ? `${text.slice(0, max)}…(+${total - Math.min(max, text.length)} chars in this frame)` : text;
  return `[frame: ${label}]\n${shown}`;
}

/** The top page's text, then each visible frame's in document order; masked before anything is cut. */
export function stitchFrameTexts(reports: FrameReport[], opts: StitchOptions = {}): string {
  const byPath = new Map<string, FrameEntry>();
  for (const r of reports) for (const e of r.entries) if (!byPath.has(key(e.path))) byPath.set(key(e.path), e);
  const hidden = new Set(reports.flatMap((r) => r.hidden));
  const topEntry = byPath.get('');
  const verdict = opts.refusal ? siteVerdicts(byPath, opts.refusal) : () => 'ok' as const;
  const blocks = [...byPath.values()]
    .filter((e) => e.path.length > 0 && e.path.length <= FRAME_TEXT.maxDepth && !e.zero && !hiddenByAncestor(e.path, hidden))
    .sort((a, b) => comparePaths(a.path, b.path))
    .map((e) => frameBlock(e, verdict(e.path), opts.mask))
    .filter((b): b is string => !!b);
  const shown = blocks.slice(0, FRAME_TEXT.maxFrames);
  const parts = [topEntry ? ownText(topEntry.text, opts.mask) : '', ...shown];
  if (blocks.length > shown.length) parts.push(`(${blocks.length - shown.length} more frames not read)`);
  return parts.filter((p, i) => i > 0 || p).join('\n');
}
