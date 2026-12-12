/**
 * The text load_all collects while it scrolls. Each step's text overlaps the text collected so
 * far; only what follows the overlap is appended. Lines are never deduplicated, so values that
 * repeat from row to row ("Active", "$10") stay where they are. A virtualized list removes rows
 * from the page once they scroll away; the collection keeps them.
 */

export interface Collected {
  readonly lines: readonly string[];
  /** Length of collectedText(). */
  readonly chars: number;
}

export type StopReason = 'end reached' | 'round limit' | 'time limit' | 'size limit' | 'page navigated' | 'stopped';

/** Rounds in a row without growth (height or collected text) after which the page counts as fully loaded. */
export const STABLE_ROUNDS_TO_END = 2;
export const ADDED_PREVIEW_CHARS = 500;
/** Collected text kept at most; loading stops once it is reached. */
export const MAX_COLLECTED_CHARS = 4_000_000;
/** Fewest lines that count as an overlap; a single line ("Active") could match anywhere. */
const MIN_OVERLAP = 2;
/** The overlap is looked for among this many last collected lines. */
const OVERLAP_WINDOW = 3000;
/** Places of one line tried as the start of an overlap, nearest the end first. */
const MAX_CANDIDATES = 64;

export function emptyCollected(): Collected {
  return { lines: [], chars: 0 };
}

function linesOf(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

const charsOf = (lines: readonly string[]) => (lines.length ? lines.reduce((n, l) => n + l.length, lines.length - 1) : 0);

interface Overlap {
  /** Start in the collected lines, start in the new lines, length. */
  i: number;
  j: number;
  k: number;
}

/** The longest run of lines shared by the end of the collection and the new text (the nearest to the end on a tie). */
function longestOverlap(c: readonly string[], n: readonly string[]): Overlap | undefined {
  const from = Math.max(0, c.length - OVERLAP_WINDOW);
  const places = new Map<string, number[]>();
  for (let i = from; i < c.length; i++) places.set(c[i], [...(places.get(c[i]) ?? []), i]);
  let best: Overlap | undefined;
  for (let j = 0; j < n.length; j++) {
    const at = places.get(n[j]) ?? [];
    for (let x = at.length - 1; x >= Math.max(0, at.length - MAX_CANDIDATES); x--) {
      const i = at[x];
      // Only from the start of a shared run: inside one, the run was already measured.
      if (i > from && j > 0 && c[i - 1] === n[j - 1]) continue;
      let k = 0;
      while (i + k < c.length && j + k < n.length && c[i + k] === n[j + k]) k++;
      if (!best || k > best.k || (k === best.k && i > best.i)) best = { i, j, k };
    }
  }
  return best && best.k >= Math.min(MIN_OVERLAP, n.length, c.length) ? best : undefined;
}

/** Whether `run` occurs as consecutive lines in `lines`. */
function containsRun(lines: readonly string[], run: readonly string[]): boolean {
  for (let s = 0; s + run.length <= lines.length; s++) if (run.every((l, x) => lines[s + x] === l)) return true;
  return false;
}

function made(lines: readonly string[]): Collected {
  return { lines, chars: charsOf(lines) };
}

/** The lines merged in after their overlap with the end of the collection (see mergeText). */
function mergeLines(c: Collected, next: readonly string[]): Collected {
  if (!next.length) return c;
  if (!c.lines.length) return made(next);
  const o = longestOverlap(c.lines, next);
  // No overlap: the list jumped more than a screen. Keep everything rather than guess.
  if (!o) return made([...c.lines, ...next]);
  const restNew = next.slice(o.j + o.k);
  if (!restNew.length) return c;
  const restOld = c.lines.slice(o.i + o.k);
  // What followed the overlap before (a footer, a "Load more") comes again in the new text: the new text replaces it.
  if (!restOld.length || containsRun(restNew, restOld)) return made([...c.lines.slice(0, o.i + o.k), ...restNew]);
  return made([...c.lines, ...restNew]);
}

/** The collection with the new text merged in after its overlap. The collection passed in is left as it was. */
export function mergeText(c: Collected, text: string): Collected {
  return mergeLines(c, linesOf(text));
}

const reversed = (lines: readonly string[]) => [...lines].reverse();

/**
 * The counterpart of mergeText for pages that grow upward: the new text comes before the
 * collection, and what precedes the overlap with its start is put in front. The same rule read
 * from the other end, so repeated values and a "Load older" line behave as they do at the bottom.
 */
export function mergeTextFront(c: Collected, text: string): Collected {
  const merged = mergeLines(made(reversed(c.lines)), reversed(linesOf(text)));
  return merged.lines.length === c.lines.length && merged.chars === c.chars ? c : made(reversed(merged.lines));
}

/** Lines of the starting text that must be missing before rows count as dropped: one changed line ("3 min ago") is not enough. */
const MIN_DROPPED_LINES = 2;

/**
 * Whether the page no longer shows rows it showed at the start (a virtualized list removes rows
 * once they scroll away). Used to tell a run that started mid-page that rows above it were never seen.
 */
export function startRowsDropped(before: string, live: string): boolean {
  const now = new Set(linesOf(live));
  return linesOf(before).filter((l) => !now.has(l)).length >= MIN_DROPPED_LINES;
}

export function collectedText(c: Collected): string {
  return c.lines.join('\n');
}

/** The start of the lines the collection holds beyond the text the page showed before loading (matched in order). */
export function addedPreview(before: string, after: Collected, max = ADDED_PREVIEW_CHARS): string {
  const had = linesOf(before);
  const added: string[] = [];
  let p = 0;
  for (const line of after.lines) {
    if (p < had.length && line === had[p]) p++;
    else added.push(line);
  }
  const text = added.join('\n');
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export interface LoadProgress {
  rounds: number;
  maxRounds: number;
  elapsedMs: number;
  maxMs: number;
  /** Rounds in a row in which neither the height nor the collected text grew. */
  stable: number;
  /** Length of the collected text so far. */
  chars?: number;
}

/** Why the loading stops now, or undefined to go on with another round. */
export function stopReason(p: LoadProgress): StopReason | undefined {
  if (p.stable >= STABLE_ROUNDS_TO_END) return 'end reached';
  if (p.chars !== undefined && p.chars >= MAX_COLLECTED_CHARS) return 'size limit';
  if (p.rounds >= p.maxRounds) return 'round limit';
  if (p.elapsedMs >= p.maxMs) return 'time limit';
  return undefined;
}

export interface LoadSummary {
  rounds: number;
  reason: StopReason;
  heightBefore: number;
  heightAfter: number;
  /** Length of the page's readable text (as get_page_text reads it) before and after. */
  charsBefore: number;
  charsAfter: number;
  /** Length of the collected text, which get_page_text and search_text read when it is the longer one. */
  collectedChars: number;
  requests: number;
  added: string;
  /** What was scrolled: "window" or a short description of the container. */
  scroller: string;
  /** Which way it loaded; down when absent. */
  direction?: 'down' | 'up';
  /** How far below the top the run started (px), for the from_top hint. */
  startTop?: number;
  /** Rows the page showed at the start were gone by the end (see startRowsDropped). */
  startRowsDropped?: boolean;
}

/** Below this many px from the top a run counts as having started at the top. */
const AT_TOP_PX = 2;

export function loadAllSummary(s: LoadSummary): string {
  const end = s.direction === 'up' ? 'top' : 'bottom';
  const where = s.reason === 'page navigated' ? 'The page navigated away while loading; the collected text was not kept.' : `The page is now scrolled to the ${end}.`;
  const lines = [
    `load_all: ${s.rounds} round${s.rounds === 1 ? '' : 's'}, stopped: ${s.reason}. ${where}`,
    `Scrolled: ${s.scroller}. Height ${s.heightBefore} → ${s.heightAfter} px. Page text ${s.charsBefore} → ${s.charsAfter} chars; collected text ${s.collectedChars} chars (the text seen while scrolling, joined where each step overlapped the last).`,
    `${s.requests} request${s.requests === 1 ? '' : 's'} caused while loading.`,
  ];
  if (s.reason !== 'page navigated' && s.collectedChars > s.charsAfter) {
    lines.push('get_page_text and search_text now read the collected text, which keeps rows the page removed while scrolling.');
  }
  if (s.reason !== 'page navigated' && s.direction !== 'up' && (s.startTop ?? 0) > AT_TOP_PX && s.startRowsDropped) {
    lines.push(
      `It started ${s.startTop} px below the top (where the page was scrolled), and the page removes rows once they scroll out of view: rows above the starting point were probably never seen. Call load_all with from_top: true to collect them too.`,
    );
  }
  lines.push(s.added ? `First text added:\n${s.added}` : 'No new text was added.');
  return lines.join('\n');
}
