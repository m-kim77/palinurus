/** How a resent request's answer differs from the recorded one. Callers pass bodies already masked. */

export interface ResponseShape {
  status?: number;
  headers: Record<string, string>;
  body?: string;
}

export interface KeyDiff {
  added: string[];
  removed: string[];
  changed: string[];
}

export interface TextDiff {
  /** 0 (nothing in common) to 1 (equal). */
  similarity: number;
  firstDiff?: { at: number; before: string; after: string };
}

export interface Comparison {
  status: { before?: number; after?: number };
  length: { before?: number; after?: number };
  headers: KeyDiff;
  json?: KeyDiff;
  text?: TextDiff;
}

/** Headers that differ on every answer and say nothing about it. */
const VOLATILE_HEADERS = new Set(['date', 'age', 'expires', 'last-modified', 'x-request-id', 'x-amzn-requestid', 'cf-ray', 'server-timing', 'report-to', 'nel']);
/** Bodies longer than this are compared on their first part only. */
const SIMILARITY_CHARS = 20_000;
const DIFF_CONTEXT = 20;
const DIFF_SPAN = 80;

const lower = (h: Record<string, string>): Map<string, string> => new Map(Object.entries(h).map(([k, v]) => [k.toLowerCase(), String(v)]));

function keyDiff(before: Map<string, string>, after: Map<string, string>): KeyDiff {
  const sorted = (xs: string[]) => [...xs].sort();
  return {
    added: sorted([...after.keys()].filter((k) => !before.has(k))),
    removed: sorted([...before.keys()].filter((k) => !after.has(k))),
    changed: sorted([...after.keys()].filter((k) => before.has(k) && before.get(k) !== after.get(k))),
  };
}

function headerDiff(before: Record<string, string>, after: Record<string, string>): KeyDiff {
  const strip = (m: Map<string, string>) => new Map([...m].filter(([k]) => !VOLATILE_HEADERS.has(k)));
  return keyDiff(strip(lower(before)), strip(lower(after)));
}

function jsonObject(text: string | undefined): Record<string, unknown> | undefined {
  if (!text || !/^\s*\{/.test(text)) return undefined;
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function bigrams(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (let i = 0; i < text.length - 1; i++) {
    const g = text.slice(i, i + 2);
    out.set(g, (out.get(g) ?? 0) + 1);
  }
  return out;
}

/** Dice coefficient over character pairs: linear in the text, unlike an edit distance. */
export function similarity(a: string, b: string): number {
  if (a === b) return 1;
  const x = bigrams(a.slice(0, SIMILARITY_CHARS));
  const y = bigrams(b.slice(0, SIMILARITY_CHARS));
  const total = [...x.values(), ...y.values()].reduce((s, n) => s + n, 0);
  if (!total) return 0;
  let shared = 0;
  for (const [g, n] of x) shared += Math.min(n, y.get(g) ?? 0);
  return Math.round(((2 * shared) / total) * 1000) / 1000;
}

function firstDiff(a: string, b: string): TextDiff['firstDiff'] {
  let at = 0;
  while (at < a.length && at < b.length && a[at] === b[at]) at++;
  const from = Math.max(0, at - DIFF_CONTEXT);
  return { at, before: a.slice(from, from + DIFF_SPAN), after: b.slice(from, from + DIFF_SPAN) };
}

function textDiff(a: string, b: string): TextDiff {
  if (a === b) return { similarity: 1 };
  return { similarity: similarity(a, b), firstDiff: firstDiff(a, b) };
}

/** The comparison of the recorded answer with the new one. */
export function compareResponses(before: ResponseShape, after: ResponseShape): Comparison {
  const base: Comparison = {
    status: { before: before.status, after: after.status },
    length: { before: before.body?.length, after: after.body?.length },
    headers: headerDiff(before.headers, after.headers),
  };
  if (before.body == null || after.body == null) return base;
  const a = jsonObject(before.body);
  const b = jsonObject(after.body);
  if (a && b) {
    const flat = (o: Record<string, unknown>) => new Map(Object.entries(o).map(([k, v]) => [k, JSON.stringify(v)]));
    return { ...base, json: keyDiff(flat(a), flat(b)) };
  }
  return { ...base, text: textDiff(before.body, after.body) };
}

function diffWords(d: KeyDiff): string {
  const parts = [d.changed.length ? `changed ${d.changed.join(', ')}` : '', d.added.length ? `added ${d.added.join(', ')}` : '', d.removed.length ? `removed ${d.removed.join(', ')}` : ''].filter(Boolean);
  return parts.length ? parts.join('; ') : 'none';
}

const oneLine = (s: string) => JSON.stringify(s);

/** The comparison as lines for the tool result. */
export function comparisonText(c: Comparison): string {
  const same = c.status.before === c.status.after ? ' (same)' : '';
  const lines = [
    `status: ${c.status.before ?? '?'} → ${c.status.after ?? '?'}${same}`,
    `body length: ${c.length.before ?? '?'} → ${c.length.after ?? '?'} chars`,
    `response headers that differ: ${diffWords(c.headers)}`,
  ];
  if (c.length.before == null) return [...lines, 'body: the original body was not recorded, so the bodies cannot be compared.'].join('\n');
  if (c.json) return [...lines, `JSON top-level keys: ${diffWords(c.json)}`].join('\n');
  if (c.text?.similarity === 1) return [...lines, 'body: bodies identical'].join('\n');
  if (c.text?.firstDiff) {
    const d = c.text.firstDiff;
    return [...lines, `body similarity: ${Math.round(c.text.similarity * 100)}%`, `first difference at char ${d.at}: before ${oneLine(d.before)} / after ${oneLine(d.after)}`].join('\n');
  }
  return lines.join('\n');
}
