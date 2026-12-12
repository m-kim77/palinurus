/**
 * search_text: grep over the page's readable text. Pure, so it can also run in a worker that is
 * terminated when a pattern takes too long (see search-run.ts).
 */
import type { SearchArgs } from './limits';

/** Longest text searched; the rest is left out and the result says so. */
export const MAX_SEARCH_CHARS = 2_000_000;
/** Stop looking for more matches after this long (checked between matches). */
export const SEARCH_BUDGET_MS = 1500;
/** Matches counted after max_matches, to report how many there were. */
const MAX_COUNTED = 10_000;
/** A context line longer than this is cut around the match. */
const LINE_CHARS = 240;
/** The listed matches stop at about this many characters; the rest are counted, not shown. */
export const SEARCH_OUTPUT_CHARS = 16_000;

export interface SearchMatch {
  offset: number;
  /** 1-based line number of the match's first character. */
  line: number;
  match: string;
  /** The matching line with `context` lines before and after it. */
  context: string[];
  /** Index of the matching line in `context`. */
  at: number;
  /** Where the match starts inside the matching line. */
  column: number;
}

export interface SearchResult {
  matches: SearchMatch[];
  total: number;
  /** Counting stopped at MAX_COUNTED. */
  countCapped: boolean;
  timedOut: boolean;
  /** The text was longer than this and only this much was searched. */
  truncatedAt?: number;
}

export interface SearchOptions {
  budgetMs?: number;
  maxChars?: number;
  now?: () => number;
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The pattern to search with (case-insensitive either way), or why the query is not a valid one. */
export function compilePattern(query: string, regex: boolean): RegExp | { error: string } {
  if (!query) return { error: 'search_text needs a non-empty query.' };
  try {
    return new RegExp(regex ? query : escapeRegex(query), 'gi');
  } catch (e) {
    return { error: `${(e as Error).message}. Fix the pattern, or call again with regex=false to search for the text as it is.` };
  }
}

/** Start offset of every line, for turning an offset into a line number. */
function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return starts;
}

function lineIndexOf(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function lineAt(text: string, starts: number[], i: number): string {
  const end = i + 1 < starts.length ? starts[i + 1] - 1 : text.length;
  return text.slice(starts[i], end);
}

function matchAt(text: string, starts: number[], offset: number, match: string, context: number): SearchMatch {
  const li = lineIndexOf(starts, offset);
  const from = Math.max(0, li - context);
  const to = Math.min(starts.length - 1, li + context);
  const lines: string[] = [];
  for (let i = from; i <= to; i++) lines.push(lineAt(text, starts, i));
  return { offset, line: li + 1, match, context: lines, at: li - from, column: offset - starts[li] };
}

export function searchText(fullText: string, args: SearchArgs, opts: SearchOptions = {}): SearchResult | { error: string } {
  const pattern = compilePattern(args.query, args.regex);
  if ('error' in pattern) return pattern;
  const maxChars = opts.maxChars ?? MAX_SEARCH_CHARS;
  const text = fullText.length > maxChars ? fullText.slice(0, maxChars) : fullText;
  const now = opts.now ?? Date.now;
  const deadline = now() + (opts.budgetMs ?? SEARCH_BUDGET_MS);
  const starts = lineStarts(text);
  const matches: SearchMatch[] = [];
  let total = 0;
  let timedOut = false;
  for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
    // An empty match would find itself again forever.
    if (m[0] === '') pattern.lastIndex = m.index + 1;
    else {
      total++;
      if (matches.length < args.maxMatches) matches.push(matchAt(text, starts, m.index, m[0], args.context));
      if (total >= MAX_COUNTED) break;
    }
    if (now() >= deadline) {
      timedOut = true;
      break;
    }
  }
  return { matches, total, countCapped: total >= MAX_COUNTED, timedOut, ...(text.length < fullText.length ? { truncatedAt: maxChars } : {}) };
}

/** A line cut to LINE_CHARS around `column` (the match), so a page of one long line stays readable. */
function clipLine(line: string, column: number): string {
  if (line.length <= LINE_CHARS) return line;
  const start = Math.max(0, Math.min(column - LINE_CHARS / 3, line.length - LINE_CHARS));
  return `${start > 0 ? '…' : ''}${line.slice(start, start + LINE_CHARS)}${start + LINE_CHARS < line.length ? '…' : ''}`;
}

/** A match with its context, leaving out context lines up to `shownTo` (already shown for the match before). */
function formatMatch(m: SearchMatch, n: number, shownTo: number): string {
  const first = m.line - m.at;
  const body = m.context.flatMap((l, i) => {
    if (i === m.at) return [`> ${clipLine(l, m.column)}`];
    return first + i <= shownTo ? [] : [`  ${clipLine(l, 0)}`];
  });
  return [`#${n} offset ${m.offset} (line ${m.line}):`, ...body].join('\n');
}

/** The matches as text blocks, as many as fit in SEARCH_OUTPUT_CHARS (always the first). */
function matchBlocks(matches: readonly SearchMatch[]): string[] {
  const blocks: string[] = [];
  let used = 0;
  let shownTo = 0;
  for (const [i, m] of matches.entries()) {
    const block = formatMatch(m, i + 1, shownTo);
    if (blocks.length && used + block.length > SEARCH_OUTPUT_CHARS) break;
    blocks.push(block);
    used += block.length + 2;
    shownTo = Math.max(shownTo, m.line - m.at + m.context.length - 1);
  }
  return blocks;
}

export interface SearchSource {
  /** The text searched is the one load_all collected (longer than the live page text). */
  collected: boolean;
  chars: number;
}

export function formatSearch(r: SearchResult, args: SearchArgs, src: SearchSource): string {
  const what = src.collected ? `the text collected by load_all (${src.chars} chars)` : `the page text (${src.chars} chars)`;
  const kind = args.regex ? 'pattern' : 'text';
  if (!r.total) {
    const notes = [r.timedOut ? ' (stopped at the time budget before the end)' : '', r.truncatedAt ? ` (only the first ${r.truncatedAt} chars were searched)` : ''].join('');
    // The query is not echoed: a part of a hidden value typed as a query would come back verbatim.
    return `No matches for the ${kind} in ${what}${notes}.`;
  }
  const count = `${r.total}${r.countCapped ? '+' : ''}`;
  const blocks = matchBlocks(r.matches);
  const cut = blocks.length < r.matches.length;
  const head =
    blocks.length < r.total
      ? `Showing ${blocks.length} of ${count} matches for the ${kind} "${args.query}" in ${what}; ${cut ? 'narrow the query or lower context' : 'raise max_matches or narrow the query'} for the rest.`
      : `${count} match${r.total === 1 ? '' : 'es'} for the ${kind} "${args.query}" in ${what}.`;
  const notes = [
    cut ? `The output limit (about ${SEARCH_OUTPUT_CHARS} chars) was reached after ${blocks.length} matches.` : '',
    r.timedOut ? 'Stopped at the time budget: there may be more matches further on.' : '',
    r.truncatedAt ? `Only the first ${r.truncatedAt} chars were searched.` : '',
    'Context lines already shown for the match before are not repeated. Read around a match with get_page_text offset=<offset>.',
  ].filter(Boolean);
  return [head, ...notes, '', blocks.join('\n\n')].join('\n');
}
