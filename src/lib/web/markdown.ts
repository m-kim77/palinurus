// The Markdown models write in their answers (bold, lists, headings, code, tables), parsed into
// a small tree the chat renders as React elements. No HTML is ever produced from the text, so a
// reply can't inject markup. Streaming text is fine: an unclosed "**" or fence just stays text
// (or code) until the rest arrives.

import { linkParts } from './links';

export type Inline =
  | { t: 'text'; text: string }
  | { t: 'code'; text: string }
  | { t: 'link'; text: string; url: string }
  | { t: 'strong' | 'em' | 'del'; children: Inline[] };

export type Align = 'left' | 'center' | 'right' | '';

export type Block =
  | { t: 'p'; children: Inline[] }
  | { t: 'h'; level: number; children: Inline[] }
  | { t: 'code'; lang: string; text: string }
  | { t: 'quote'; children: Block[] }
  | { t: 'list'; ordered: boolean; start: number; items: Block[][] }
  | { t: 'hr' }
  | { t: 'table'; align: Align[]; head: Inline[][]; rows: Inline[][][] };

// ---------- inline ----------

/** Private-use characters stand in for code spans, links and escapes while emphasis is parsed. */
const ATOM_BASE = 0xe000;
const ATOM_RE = /[-]/;

const EMPHASIS: { re: RegExp; t: 'strong' | 'em' | 'del' | 'both' }[] = [
  { re: /\*\*\*(?=\S)([\s\S]*?\S)\*\*\*/, t: 'both' },
  { re: /\*\*(?=\S)([\s\S]*?\S)\*\*/, t: 'strong' },
  { re: /(?<![\p{L}\p{N}_])__(?=\S)([\s\S]*?\S)__(?![\p{L}\p{N}_])/u, t: 'strong' },
  { re: /~~(?=\S)([\s\S]*?\S)~~/, t: 'del' },
  { re: /(?<!\*)\*(?=[^\s*])([^*]*?[^\s*])\*(?!\*)/, t: 'em' },
  { re: /(?<![\p{L}\p{N}_])_(?=[^\s_])([^_]*?[^\s_])_(?![\p{L}\p{N}_])/u, t: 'em' },
];

export function parseInline(text: string): Inline[] {
  const atoms: Inline[] = [];
  const atom = (a: Inline) => String.fromCharCode(ATOM_BASE + atoms.push(a) - 1);
  // Text that already holds private-use characters is left as it is (no atoms to confuse).
  if (ATOM_RE.test(text)) return [{ t: 'text', text }];

  let s = text
    .replace(/\\([\\`*_~#[\]()|>+\-.!])/g, (_, c: string) => atom({ t: 'text', text: c }))
    .replace(/(`+)([^`\n]|[^`\n][\s\S]*?[^`])\1(?!`)/g, (_, _ticks, code: string) => atom({ t: 'code', text: restore(code.replace(/^ (.*) $/s, '$1'), atoms, '\\') }));
  s = linkParts(s)
    .map((p) => ('url' in p ? atom({ t: 'link', text: restore(p.text, atoms), url: p.url }) : p.text))
    .join('');
  return emphasis(s, atoms);
}

/** Atoms inside a link's label go back to their plain text. */
function restore(s: string, atoms: Inline[], escapePrefix = ''): string {
  return s.replace(/[-]/g, (c) => {
    const a = atoms[c.charCodeAt(0) - ATOM_BASE];
    return a && 'text' in a ? escapePrefix + a.text : c;
  });
}

function emphasis(s: string, atoms: Inline[]): Inline[] {
  let best: { index: number; length: number; inner: string; t: 'strong' | 'em' | 'del' | 'both' } | null = null;
  for (const e of EMPHASIS) {
    const m = e.re.exec(s);
    if (m && (!best || m.index < best.index)) best = { index: m.index, length: m[0].length, inner: m[1], t: e.t };
  }
  if (!best) return plain(s, atoms);
  return [
    ...plain(s.slice(0, best.index), atoms),
    best.t === 'both' ? { t: 'strong', children: [{ t: 'em', children: emphasis(best.inner, atoms) }] } : { t: best.t, children: emphasis(best.inner, atoms) },
    ...emphasis(s.slice(best.index + best.length), atoms),
  ];
}

function plain(s: string, atoms: Inline[]): Inline[] {
  const out: Inline[] = [];
  let buf = '';
  for (const c of s) {
    const code = c.charCodeAt(0);
    const a = code >= ATOM_BASE ? atoms[code - ATOM_BASE] : undefined;
    if (!a) {
      buf += c;
      continue;
    }
    if (a.t === 'text') {
      buf += a.text;
      continue;
    }
    if (buf) out.push({ t: 'text', text: buf });
    buf = '';
    out.push(a);
  }
  if (buf) out.push({ t: 'text', text: buf });
  return out;
}

// ---------- blocks ----------

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/;
const HEADING = /^ {0,3}(#{1,6})(?:\s+(.*?))?(?:\s+#+)?\s*$/;
const HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}> ?/;
const LIST = /^(\s*)([-*+]|(\d{1,9})[.)])(?:[ \t]+|$)/;
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

const indentOf = (line: string) => line.match(/^\s*/)![0].replace(/\t/g, '    ').length;
const blank = (line: string) => !line.trim();

function dedent(line: string, n: number): string {
  let i = 0;
  let w = 0;
  while (i < line.length && w < n && (line[i] === ' ' || line[i] === '\t')) {
    w += line[i] === '\t' ? 4 : 1;
    i++;
  }
  return line.slice(i);
}

function cells(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  // A "|" inside a code span or escaped as "\|" stays in its cell.
  const out: string[] = [];
  let cur = '';
  let tick = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && s[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (c === '`') {
      tick = !tick;
      cur += c;
    } else if (c === '|' && !tick) {
      out.push(cur.trim());
      cur = '';
    } else cur += c;
  }
  out.push(cur.trim());
  return out;
}

function isTableStart(lines: string[], i: number): boolean {
  return i + 1 < lines.length && lines[i].includes('|') && TABLE_SEP.test(lines[i + 1]) && lines[i + 1].includes('-') && (lines[i + 1].includes('|') || cells(lines[i]).length === 1);
}

/** Lines that end a paragraph: any other kind of block starting. */
function startsBlock(lines: string[], i: number): boolean {
  const l = lines[i];
  return FENCE.test(l) || HEADING.test(l) || HR.test(l) || QUOTE.test(l) || LIST.test(l) || isTableStart(lines, i);
}

export function parseMarkdown(text: string): Block[] {
  return blocks(text.replace(/\r\n?/g, '\n').split('\n'));
}

function blocks(lines: string[]): Block[] {
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (blank(line)) {
      i++;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence) {
      const mark = fence[1];
      const ind = indentOf(line);
      const body: string[] = [];
      i++;
      while (i < lines.length && !new RegExp(`^ {0,3}${mark[0] === '`' ? '`' : '~'}{${mark.length},}\\s*$`).test(lines[i])) body.push(dedent(lines[i++], ind));
      i++; // the closing fence (or past the end while it streams)
      out.push({ t: 'code', lang: fence[2], text: body.join('\n') });
      continue;
    }

    const h = HEADING.exec(line);
    if (h) {
      out.push({ t: 'h', level: h[1].length, children: parseInline(h[2] ?? '') });
      i++;
      continue;
    }

    if (HR.test(line)) {
      out.push({ t: 'hr' });
      i++;
      continue;
    }

    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i])) body.push(lines[i++].replace(QUOTE, ''));
      out.push({ t: 'quote', children: blocks(body) });
      continue;
    }

    if (isTableStart(lines, i)) {
      const head = cells(line);
      const align: Align[] = cells(lines[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : ''));
      i += 2;
      const rows: Inline[][][] = [];
      while (i < lines.length && !blank(lines[i]) && lines[i].includes('|')) {
        const r = cells(lines[i++]);
        rows.push(head.map((_, k) => parseInline(r[k] ?? '')));
      }
      out.push({ t: 'table', align: head.map((_, k) => align[k] ?? ''), head: head.map((c) => parseInline(c)), rows });
      continue;
    }

    const li = LIST.exec(line);
    if (li) {
      i = list(lines, i, out);
      continue;
    }

    const para: string[] = [line.trim()];
    i++;
    while (i < lines.length && !blank(lines[i]) && !startsBlock(lines, i)) para.push(lines[i++].trim());
    out.push({ t: 'p', children: parseInline(para.join('\n')) });
  }
  return out;
}

/** One list starting at lines[i]; returns the index after it. */
function list(lines: string[], i: number, out: Block[]): number {
  const first = LIST.exec(lines[i])!;
  const ordered = first[3] !== undefined;
  const base = indentOf(lines[i]);
  const items: Block[][] = [];
  while (i < lines.length) {
    const m = LIST.exec(lines[i]);
    if (!m || indentOf(lines[i]) !== base || (m[3] !== undefined) !== ordered) break;
    const contentIndent = m[0].replace(/\t/g, '    ').length;
    const body = [lines[i].slice(m[0].length)];
    i++;
    // The item goes on while lines are indented past its marker (blank lines in between too).
    while (i < lines.length) {
      if (blank(lines[i])) {
        let j = i;
        while (j < lines.length && blank(lines[j])) j++;
        if (j < lines.length && indentOf(lines[j]) > base) {
          while (i < j) body.push(lines[i++]);
          continue;
        }
        break;
      }
      if (indentOf(lines[i]) <= base) break;
      body.push(dedent(lines[i], Math.min(contentIndent, indentOf(lines[i]))));
      i++;
    }
    items.push(blocks(body));
    // A blank line between items keeps the list going.
    let j = i;
    while (j < lines.length && blank(lines[j])) j++;
    const next = j < lines.length ? LIST.exec(lines[j]) : null;
    if (j > i && next && indentOf(lines[j]) === base && (next[3] !== undefined) === ordered) i = j;
  }
  out.push({ t: 'list', ordered, start: ordered ? Number(first[3]) : 1, items });
  return i;
}
