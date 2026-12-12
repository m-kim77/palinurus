/**
 * The text load_all collects while it scrolls: every line seen at any step, once, in the order
 * first seen. A virtualized list removes rows from the page once they scroll away; the
 * collection keeps them.
 */

export interface Collected {
  readonly lines: readonly string[];
  readonly seen: ReadonlySet<string>;
}

export type StopReason = 'end reached' | 'round limit' | 'time limit' | 'page navigated' | 'stopped';

/** Rounds in a row without growth (height or collected text) after which the page counts as fully loaded. */
export const STABLE_ROUNDS_TO_END = 2;
export const ADDED_PREVIEW_CHARS = 500;

export function emptyCollected(): Collected {
  return { lines: [], seen: new Set() };
}

function linesOf(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

/** The collection with the lines of `text` it had not seen yet appended. The collection passed in is left as it was. */
export function mergeText(c: Collected, text: string): Collected {
  const fresh: string[] = [];
  const seen = new Set(c.seen);
  for (const line of linesOf(text)) {
    if (seen.has(line)) continue;
    seen.add(line);
    fresh.push(line);
  }
  return fresh.length ? { lines: [...c.lines, ...fresh], seen } : c;
}

export function collectedText(c: Collected): string {
  return c.lines.join('\n');
}

/** The start of what the collection holds beyond the text the page showed before loading. */
export function addedPreview(before: string, after: Collected, max = ADDED_PREVIEW_CHARS): string {
  const had = new Set(linesOf(before));
  const added = after.lines.filter((l) => !had.has(l)).join('\n');
  return added.length > max ? `${added.slice(0, max)}…` : added;
}

export interface LoadProgress {
  rounds: number;
  maxRounds: number;
  elapsedMs: number;
  maxMs: number;
  /** Rounds in a row in which neither the height nor the collected text grew. */
  stable: number;
}

/** Why the loading stops now, or undefined to go on with another round. */
export function stopReason(p: LoadProgress): StopReason | undefined {
  if (p.stable >= STABLE_ROUNDS_TO_END) return 'end reached';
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
}

export function loadAllSummary(s: LoadSummary): string {
  const where = s.reason === 'page navigated' ? 'The page navigated away while loading; the collected text was not kept.' : 'The page is now scrolled to the bottom.';
  const lines = [
    `load_all: ${s.rounds} round${s.rounds === 1 ? '' : 's'}, stopped: ${s.reason}. ${where}`,
    `Scrolled: ${s.scroller}. Height ${s.heightBefore} → ${s.heightAfter} px. Page text ${s.charsBefore} → ${s.charsAfter} chars; collected text ${s.collectedChars} chars (lines seen while scrolling, duplicates removed).`,
    `${s.requests} request${s.requests === 1 ? '' : 's'} caused while loading.`,
  ];
  if (s.reason !== 'page navigated' && s.collectedChars > s.charsAfter) {
    lines.push('get_page_text and search_text now read the collected text, which keeps rows the page removed while scrolling.');
  }
  lines.push(s.added ? `First text added:\n${s.added}` : 'No new text was added.');
  return lines.join('\n');
}
