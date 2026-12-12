/**
 * search_sources, as pure functions so it can run in a terminable worker: presets for what a
 * tester looks for in a page's scripts, secret spans that stay hidden, and the grouped result.
 */
import { isSecretName } from '../browser/redact';
import { looksLikeCredential } from '../read/credentials';

export interface Source {
  /** "s1", "s2"…: what get_source takes. */
  id: string;
  url: string;
  text: string;
  /** An inline <script> of a document. */
  inline?: boolean;
  /** The script comes from a site the user opened up: its secrets are shown as they are. */
  raw?: boolean;
}

export type PresetName = 'endpoints' | 'secrets' | 'sinks' | 'comments' | 'sourcemaps';

const QUOTED_PATH = String.raw`(["'\x60])\/[A-Za-z0-9_-]+(?:\/[\w\-.{}:$]*)*(?:\?[^"'\x60\s]*)?\1`;
const QUOTED_URL = String.raw`(["'\x60])(?:https?|wss?):\/\/[^"'\x60\s]+\2`;

/** The regular expressions behind each preset (case-insensitive). `secrets` is computed by secretSpans. */
export const PRESETS: Record<PresetName, string> = {
  endpoints: `${QUOTED_PATH}|${QUOTED_URL}`,
  secrets: '',
  sinks: String.raw`\.(?:inner|outer)HTML\s*=(?!=)|insertAdjacentHTML\s*\(|document\.write(?:ln)?\s*\(|\beval\s*\(|new\s+Function\s*\(|set(?:Timeout|Interval)\s*\(\s*["'\x60]|addEventListener\s*\(\s*["'\x60]message["'\x60]|\bonmessage\s*=(?!=)|\blocation(?:\.href)?\s*=(?!=)|location\.(?:assign|replace)\s*\(|dangerouslySetInnerHTML`,
  comments: String.raw`(?:\/\/|\/\*|<!--)\s*(?:TODO|FIXME|HACK|XXX|BUG)\b[^\n]*?(?=\s*\*\/|\s*-->|\n|$)|\b(?:debug|isDebug|debugMode|DEBUG_MODE)\s*[:=]\s*(?:true|!0|1)\b`,
  sourcemaps: String.raw`\/\/[#@]\s*sourceMappingURL=\S+|\/\*[#@]\s*sourceMappingURL=[^*]+\*\/`,
};

const PRESET_NAMES = Object.keys(PRESETS) as PresetName[];

/** Key-shaped strings, whatever they are called. */
const KEY_SHAPES: { kind: string; re: RegExp }[] = [
  { kind: 'JWT', re: /\beyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]{6,}/g },
  { kind: 'OpenAI-style secret key', re: /\bsk-[\w-]{16,}/g },
  { kind: 'GitHub token', re: /\bgh[pousr]_\w{20,}/g },
  { kind: 'AWS access key id', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: 'Slack token', re: /\bxox[abposr]-[\w-]{10,}/g },
  { kind: 'Google API key', re: /\bAIza[\w-]{30,}/g },
  { kind: 'Stripe key', re: /\b(?:sk|rk|pk)_(?:live|test)_\w{16,}/g },
  { kind: 'private key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
];
/**
 * `name = "value"` and `name: 'value'`: the value is a secret when the name reads like a credential.
 * A name starts only where a word does and is at most 64 characters, so a long run of word
 * characters (an inlined base64 blob) is tried once, not from each of its characters.
 */
const NAMED_VALUE = /(["']?)(?<![\w$-])([A-Za-z_$][\w$-]{0,63})\1\s*[:=]\s*(["'\x60])([^"'\x60\n]{4,})\3/g;
/** The same written as JSON inside a string: `\"name\":\"value\"`. */
const ESCAPED_NAMED_VALUE = /(?<!\\)\\+(["'])([A-Za-z_$][\w$-]{0,63})\\+\1\s*:\s*\\+(["'])((?:[^"'\\\n]|\\(?!["']))+)\\+\3/g;
/** A value stored or sent under a name: `setItem('access_token', 'value')`, `setRequestHeader('X-Api-Key', 'value')`. */
const NAMED_CALL = /\.(?:setItem|setRequestHeader|set|append)\(\s*(["'\x60])([A-Za-z_$][\w$.-]{0,63})\1\s*,\s*(["'\x60])([^"'\x60\n]{4,})\3/g;
/** `name=value` in an address's query or fragment. */
const URL_PARAM = /[?&#;]([A-Za-z_$][\w$.-]{0,63})=([^&#"'\x60\s<>]+)/g;
/** Only a value at least this long shows its first 4 and last 2 characters; a shorter one is hidden whole. */
const MIN_SHOWN_FOR_SHORTEN = 20;

export interface Span {
  start: number;
  end: number;
  kind: string;
}

/** Where secrets are in a script: key-shaped strings first, then values of credential-named assignments. */
export function secretSpans(text: string): Span[] {
  const shaped = KEY_SHAPES.flatMap(({ kind, re }) => [...text.matchAll(re)].map((m) => ({ start: m.index, end: m.index + m[0].length, kind })));
  const named = [...text.matchAll(NAMED_VALUE), ...text.matchAll(ESCAPED_NAMED_VALUE), ...text.matchAll(NAMED_CALL)].flatMap((m) => {
    if (!looksLikeCredential(m[2]) && !isSecretName(m[2])) return [];
    const close = m[0].length - m[0].replace(/\\*["'\x60]$/, '').length;
    const start = m.index + m[0].length - close - m[4].length;
    return [{ start, end: start + m[4].length, kind: 'credential-named value' }];
  });
  const params = [...text.matchAll(URL_PARAM)].flatMap((m) => {
    if (!looksLikeCredential(m[1]) && !isSecretName(m[1])) return [];
    const start = m.index + m[0].length - m[2].length;
    return [{ start, end: start + m[2].length, kind: 'credential in an address' }];
  });
  const overlaps = (a: Span, b: Span) => a.start < b.end && b.start < a.end;
  const kept = shaped.reduce<Span[]>((acc, s) => (acc.some((k) => overlaps(k, s)) ? acc : [...acc, s]), []);
  const all = [...named, ...params].reduce<Span[]>((acc, s) => (acc.some((k) => overlaps(k, s)) ? acc : [...acc, s]), kept);
  return all.sort((a, b) => a.start - b.start);
}

/** The first 4 and last 2 characters of a secret; a short one is hidden whole. */
export function shorten(value: string): string {
  return value.length < MIN_SHOWN_FOR_SHORTEN ? '••••' : `${value.slice(0, 4)}…${value.slice(-2)}`;
}

export const SOURCE_LIMITS = {
  contextDefault: 80,
  contextMax: 300,
  matchesDefault: 30,
  matchesMax: 200,
  /** Text searched in all; scripts past it are counted and left out. */
  totalChars: 20_000_000,
  /** Matches counted past max_matches, to say how many there are. */
  countedMax: 10_000,
  /** A longer match is shown cut to this many characters (with its context before it). */
  matchShownChars: 200,
} as const;

/** The listed matches stop at about this many characters; the rest are counted, not shown. */
export const SOURCE_OUTPUT_CHARS = 30_000;

export interface SourceSearchArgs {
  query: string;
  regex: boolean;
  preset?: PresetName;
  context: number;
  maxMatches: number;
  urlFilter: string;
  includeInline: boolean;
}

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));
const flag = (v: unknown, dflt: boolean) => (v === undefined ? dflt : v === true || v === 'true');
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The arguments, or what is wrong with them in words a model can act on. */
export function readSourceSearchArgs(args: Record<string, unknown>): SourceSearchArgs | { error: string } {
  const query = typeof args.query === 'string' ? args.query : '';
  const preset = typeof args.preset === 'string' && args.preset.trim() ? args.preset.trim().toLowerCase() : undefined;
  if (preset && !PRESET_NAMES.includes(preset as PresetName)) return { error: `Unknown preset "${preset}". Use one of: ${PRESET_NAMES.join(', ')}.` };
  if (!query && !preset) return { error: 'search_sources needs a query or a preset (endpoints, secrets, sinks, comments, sourcemaps).' };
  const regex = flag(args.regex, false);
  if (query && regex) {
    try {
      new RegExp(query);
    } catch (e) {
      return { error: `${(e as Error).message}. Fix the pattern, or call again with regex=false.` };
    }
  }
  return {
    query,
    regex,
    ...(preset ? { preset: preset as PresetName } : {}),
    context: clamp(Math.floor(Number(args.context) || SOURCE_LIMITS.contextDefault), 0, SOURCE_LIMITS.contextMax),
    maxMatches: clamp(Math.floor(Number(args.max_matches) || SOURCE_LIMITS.matchesDefault), 1, SOURCE_LIMITS.matchesMax),
    urlFilter: typeof args.url_filter === 'string' ? args.url_filter.trim().toLowerCase() : '',
    includeInline: flag(args.include_inline, true),
  };
}

export interface SourceMatch {
  line: number;
  column: number;
  match: string;
  context: string;
  /** The secrets preset: what kind of secret. */
  kind?: string;
}

export interface ScriptResult {
  id: string;
  url: string;
  total: number;
  matches: SourceMatch[];
}

export interface SourceSearchResult {
  scripts: ScriptResult[];
  /** More matches exist than were shown. */
  more: boolean;
  /** Counting stopped at countedMax. */
  countCapped: boolean;
}

interface Hit {
  start: number;
  end: number;
  kind?: string;
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return starts;
}

function lineIndex(starts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** The text of [from, to) with the secret spans in it replaced. */
function masked(text: string, from: number, to: number, spans: readonly Span[], replace: (v: string) => string): string {
  let out = '';
  let at = from;
  for (const s of spans) {
    if (s.end <= from || s.start >= to) continue;
    out += text.slice(at, Math.max(at, s.start));
    out += replace(text.slice(s.start, s.end));
    at = Math.max(at, s.end);
  }
  return out + text.slice(Math.min(at, to), to);
}

/** Stands in for each character of a hidden value in the text a query runs on. */
const BLANK = '\u2022';

/**
 * The text with every hidden value replaced by blanks of the same length, so offsets still line up
 * but no query, lookaround included, can test what a hidden value holds.
 */
function blanked(text: string, spans: readonly Span[]): string {
  return masked(text, 0, text.length, spans, (v) => BLANK.repeat(v.length));
}

function hitsOf(text: string, args: SourceSearchArgs, spans: readonly Span[]): Hit[] {
  if (args.preset === 'secrets' && !args.query) return spans.map((s) => ({ start: s.start, end: s.end, kind: s.kind }));
  const source = args.query ? (args.regex ? args.query : escapeRe(args.query)) : PRESETS[args.preset!];
  const re = new RegExp(source, 'gi');
  const out: Hit[] = [];
  for (const m of text.matchAll(re)) {
    if (!m[0]) continue;
    out.push({ start: m.index, end: m.index + m[0].length });
    if (out.length >= SOURCE_LIMITS.countedMax) break;
  }
  return out;
}

interface Opts {
  /** The site is one the user opened up: secrets as they are. */
  raw: boolean;
}

function toMatch(text: string, starts: readonly number[], hit: Hit, args: SourceSearchArgs, spans: readonly Span[], raw: boolean): SourceMatch {
  const li = lineIndex(starts, hit.start);
  const lineStart = starts[li];
  const lineEnd = li + 1 < starts.length ? starts[li + 1] - 1 : text.length;
  const from = Math.max(lineStart, hit.start - args.context);
  // A long match (a regex over a minified line) is cut, and its context then ends at the cut.
  const end = Math.min(hit.end, hit.start + SOURCE_LIMITS.matchShownChars);
  const cut = end < hit.end ? '…' : '';
  const to = cut ? end : Math.min(lineEnd, hit.end + args.context);
  const replace = args.preset === 'secrets' ? shorten : () => '••••';
  const show = (a: number, b: number) => (raw ? text.slice(a, b) : masked(text, a, b, spans, replace));
  return { line: li + 1, column: hit.start - lineStart + 1, match: show(hit.start, end) + cut, context: show(from, to) + cut, ...(hit.kind ? { kind: hit.kind } : {}) };
}

/** What a match takes in the result text, roughly. */
const matchChars = (m: SourceMatch) => m.context.length + (m.kind ? m.match.length : 0) + 24;

/**
 * The hits of one script. Unless the script is shown as it is, the query runs on the blanked text and
 * hits touching a hidden value are dropped without a word: a count or a note would tell, one
 * character at a time, what the value is.
 */
function scriptHits(text: string, args: SourceSearchArgs, spans: readonly Span[], raw: boolean): Hit[] {
  if (raw) return hitsOf(text, args, spans);
  const all = hitsOf(blanked(text, spans), args, spans);
  if (args.preset === 'secrets' && !args.query) return all;
  return all.filter((h) => !spans.some((sp) => h.start < sp.end && sp.start < h.end));
}

export function searchSources(sources: readonly Source[], args: SourceSearchArgs, opts: Opts): SourceSearchResult {
  let shown = 0;
  let used = 0;
  let countCapped = false;
  const scripts: ScriptResult[] = [];
  for (const s of sources) {
    if (args.urlFilter && !s.url.toLowerCase().includes(args.urlFilter)) continue;
    if (s.inline && !args.includeInline) continue;
    const raw = opts.raw || !!s.raw;
    const spans = secretSpans(s.text);
    const hits = scriptHits(s.text, args, spans, raw);
    if (hits.length >= SOURCE_LIMITS.countedMax) countCapped = true;
    if (!hits.length) continue;
    const starts = lineStarts(s.text);
    const matches: SourceMatch[] = [];
    for (const h of hits) {
      if (shown >= args.maxMatches) break;
      const m = toMatch(s.text, starts, h, args, spans, raw);
      // The output limit, past the first match: the rest are counted.
      if (shown && used + matchChars(m) > SOURCE_OUTPUT_CHARS) break;
      matches.push(m);
      shown++;
      used += matchChars(m);
    }
    scripts.push({ id: s.id, url: s.url, total: hits.length, matches });
  }
  const total = scripts.reduce((n, s) => n + s.total, 0);
  return { scripts, more: total > shown, countCapped };
}

export interface SourceMeta {
  /** Scripts whose text could not be read, each with the reason. */
  unavailable: readonly string[];
  /** The size cap, when it was hit. */
  cappedAt?: number;
  /** Scripts left out by the cap. */
  skipped: number;
  /** Scripts searched. */
  scripts: number;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 'es'}`;

export function sourceSearchText(r: SourceSearchResult, meta: SourceMeta): string {
  const total = r.scripts.reduce((n, s) => n + s.total, 0);
  const head = total
    ? `${plural(total, 'match')}${r.countCapped ? '+' : ''} in ${r.scripts.length} of ${meta.scripts} scripts.${r.more ? ` Not all are shown (at most max_matches, and about ${SOURCE_OUTPUT_CHARS} characters of matches): narrow the query or url_filter, lower context, or raise max_matches.` : ''}`
    : `No matches in ${meta.scripts} scripts.`;
  const groups = r.scripts.flatMap((s) => [
    `[${s.id}] ${s.url} · ${plural(s.total, 'match')}${s.matches.length < s.total ? ` (${s.matches.length} shown)` : ''}`,
    ...s.matches.map((m) => `  ${m.line}:${m.column}${m.kind ? ` ${m.kind} ${m.match}` : ''} · ${m.context.replace(/\s+/g, ' ')}`),
  ]);
  const notes = [
    ...(meta.cappedAt ? [`Only the first ${Math.round(meta.cappedAt / 1_000_000)} MB of script text was searched; ${meta.skipped} scripts were not searched (use url_filter to pick them).`] : []),
    ...(meta.unavailable.length ? ['Not searched:', ...meta.unavailable.map((u) => `  ${u}`)] : []),
  ];
  return [
    head,
    ...groups,
    ...notes,
    'Searched what the browser already loaded; nothing was fetched from the site. get_source with a script id, line and column shows the code around a match.',
  ].join('\n');
}

/** A hidden value at its own length: the first 4 and last 2 characters kept when it is long enough. */
function shortenInPlace(value: string): string {
  if (value.length < MIN_SHOWN_FOR_SHORTEN) return BLANK.repeat(value.length);
  return `${value.slice(0, 4)}${BLANK.repeat(value.length - 6)}${value.slice(-2)}`;
}

/** A whole script with every secret shortened in place, so lines and columns stay where they were. */
export function maskSourceText(text: string): string {
  return masked(text, 0, text.length, secretSpans(text), shortenInPlace);
}

const INLINE_SCRIPT = /<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script\s*>/gi;

/** The inline <script> elements of a document's HTML (not empty), with the 1-based line each opens on. */
export function inlineScripts(html: string): { text: string; line: number }[] {
  const out: { text: string; line: number }[] = [];
  // Lines are counted from the previous script on, not from the top each time.
  let line = 1;
  let counted = 0;
  for (const m of html.matchAll(INLINE_SCRIPT)) {
    for (let i = html.indexOf('\n', counted); i >= 0 && i < m.index; i = html.indexOf('\n', i + 1)) line++;
    counted = m.index;
    if (m[1].trim()) out.push({ text: m[1], line });
  }
  return out;
}
