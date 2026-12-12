/**
 * get_source's stretch of a script: numbered lines around a position, and for a minified line a
 * small formatter that breaks on ; { } (outside strings) so the code around the position reads.
 */
import { maskSourceText } from './sources';

/** A line longer than this is treated as minified and pretty-printed around the column. */
export const MINIFIED_LINE_CHARS = 500;
/** Characters of a minified line formatted around the position. */
const FORMAT_WINDOW = 8_000;
const INDENT = '  ';

export interface Formatted {
  lines: string[];
  /** Index in `lines` of the line holding the position. */
  target: number;
}

interface State {
  lines: string[];
  current: string;
  depth: number;
  target: number;
}

function flush(st: State): State {
  const text = st.current.trim();
  if (!text) return { ...st, current: '' };
  return { ...st, lines: [...st.lines, INDENT.repeat(Math.max(0, st.depth)) + text], current: '' };
}

/** `code` from about `window/2` before `at` to as far after, broken into lines with indentation. */
export function formatAround(code: string, at: number, window: number = FORMAT_WINDOW): Formatted {
  const from = Math.max(0, at - Math.floor(window / 2));
  const to = Math.min(code.length, at + Math.floor(window / 2));
  let st: State = { lines: [], current: '', depth: 0, target: -1 };
  let quote: string | null = null;
  for (let i = from; i < to; i++) {
    const ch = code[i];
    if (i === at) st = { ...st, target: st.lines.length };
    if (quote) {
      st = { ...st, current: st.current + ch };
      if (ch === '\\' && i + 1 < to) st = { ...st, current: st.current + code[++i] };
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    if (ch === '\n') {
      st = flush(st);
      continue;
    }
    if (ch === '}') {
      st = flush(st);
      st = { ...st, depth: Math.max(0, st.depth - 1) };
      st = flush({ ...st, current: '}' });
      continue;
    }
    st = { ...st, current: st.current + ch };
    if (ch === ';') st = flush(st);
    if (ch === '{') st = { ...flush(st), depth: st.depth + 1 };
  }
  st = flush(st);
  return { lines: st.lines, target: st.target < 0 ? Math.max(0, st.lines.length - 1) : Math.min(st.target, st.lines.length - 1) };
}

export interface StretchArgs {
  line: number;
  column: number;
  before: number;
  after: number;
}

function numbered(lines: readonly string[], first: number, target: number): string[] {
  const width = String(first + lines.length - 1).length;
  return lines.map((l, i) => `${first + i === target ? '>' : ' '} ${String(first + i).padStart(width)} | ${l}`);
}

/** The lines around line:column (1-based), pretty-printed when that line is minified. */
export function sourceStretch(code: string, a: StretchArgs): string {
  const lines = code.split('\n');
  if (a.line < 1 || a.line > lines.length) return `The script has only ${lines.length} lines; line ${a.line} is past the end.`;
  const text = lines[a.line - 1];
  if (text.length <= MINIFIED_LINE_CHARS) {
    const first = Math.max(1, a.line - a.before);
    const last = Math.min(lines.length, a.line + a.after);
    return numbered(lines.slice(first - 1, last), first, a.line).join('\n');
  }
  const at = Math.min(text.length - 1, Math.max(0, a.column - 1));
  const f = formatAround(text, at);
  const start = Math.max(0, f.target - a.before);
  const shown = f.lines.slice(start, f.target + a.after + 1);
  return [
    `Line ${a.line} is minified (${text.length} chars); pretty-printed around column ${a.column} (formatted lines, not file lines):`,
    ...shown.map((l, i) => `${start + i === f.target ? '>' : ' '} ${l}`),
  ].join('\n');
}

/**
 * What get_source shows: the stretch, with secrets shortened over the whole script first (unless the
 * script's site is opened up), so a value the window or a line break cuts in two is still hidden.
 */
export function sourceExcerpt(code: string, a: StretchArgs, raw: boolean): string {
  return sourceStretch(raw ? code : maskSourceText(code), a);
}
