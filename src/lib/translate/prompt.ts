// Prompts for page-text and image translation, and tolerant parsers for what
// local models send back (fenced JSON, wrapped objects, numbered lines…).
import type { BoxFormat } from '../settings-store';
import { findLanguage } from './languages';

export function languageName(code: string): string {
  return findLanguage(code)?.english ?? code;
}

function glossaryBlock(glossary?: string): string {
  const lines = (glossary ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  return lines.length ? `\nAlways use these translations (source = target):\n${lines.join('\n')}\n` : '';
}

export function textSystemPrompt(opts: { target: string; glossary?: string; markers?: boolean }): string {
  const lang = languageName(opts.target);
  return [
    `You are a professional translator. Translate every string in the JSON array the user sends into ${lang}.`,
    'Rules:',
    '- Translate the meaning naturally, as a native writer would; keep the tone, names, numbers, URLs, code, and emoji.',
    `- If a string is already in ${lang}, or is only a name, number or code, return it unchanged.`,
    opts.markers
      ? '- Strings contain tags like <t1>…</t1>. Keep every tag exactly once and put the translation of the tagged words inside it; you may reorder the tags to fit the grammar.'
      : '- Do not add notes, quotes, or explanations.',
    '- Reply with ONLY a JSON array of translated strings: the same number of items, in the same order.',
    glossaryBlock(opts.glossary),
  ]
    .filter(Boolean)
    .join('\n');
}

export function textUserPrompt(texts: string[], context?: string): string {
  return `${context ? `(Context: from the web page "${context.slice(0, 120)}")\n` : ''}${JSON.stringify(texts)}`;
}

/** Strips ```json fences and finds the outermost JSON value in a reply. */
export function extractJson(text: string): unknown {
  const cleaned = text.replace(/```(?:json|JSON)?/g, '').trim();
  // Try each opening bracket in turn ("Here [note]: [...]" starts at the second one).
  let tries = 0;
  for (let start = cleaned.search(/[[{]/); start >= 0 && tries < 12; tries++) {
    const close = cleaned[start] === '[' ? ']' : '}';
    for (let end = cleaned.lastIndexOf(close); end > start; end = cleaned.lastIndexOf(close, end - 1)) {
      const slice = cleaned.slice(start, end + 1);
      for (const candidate of [slice, slice.replace(/,\s*([}\]])/g, '$1')]) {
        try {
          return JSON.parse(candidate);
        } catch {
          /* try a shorter slice */
        }
      }
    }
    // Before looking inside: fix this value's brackets (seen: Gemma closing an object
    // with "]", output cut off mid-list). An inner array would parse but be the wrong value.
    try {
      return JSON.parse(repairJson(cleaned.slice(start)).replace(/,\s*([}\]])/g, '$1'));
    } catch {
      /* not this one */
    }
    const next = cleaned.slice(start + 1).search(/[[{]/);
    start = next < 0 ? -1 : start + 1 + next;
  }
  return undefined;
}

/**
 * Makes brackets balance: a closer that doesn't match the innermost opener closes
 * the openers in between (or is dropped when nothing matches), and whatever is
 * still open at the end is closed. Text after the outermost value is dropped.
 */
export function repairJson(s: string): string {
  const stack: string[] = [];
  let out = '';
  let inStr = false;
  let esc = false;
  const closer = (open: string) => (open === '{' ? '}' : ']');
  for (const ch of s) {
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
    } else if (ch === '{' || ch === '[') {
      stack.push(ch);
      out += ch;
    } else if (ch === '}' || ch === ']') {
      const idx = stack.lastIndexOf(ch === '}' ? '{' : '[');
      if (idx < 0) continue;
      while (stack.length - 1 > idx) out += closer(stack.pop()!);
      stack.pop();
      out += ch;
      if (!stack.length) return out;
    } else out += ch;
  }
  if (inStr) out += '"';
  while (stack.length) out += closer(stack.pop()!);
  return out;
}

function asString(v: unknown): string | undefined {
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    for (const k of ['translation', 'translated', 'tr', 'text', 'target', 'value']) if (typeof o[k] === 'string') return o[k] as string;
  }
  return undefined;
}

/** The translated strings for a batch of n, or null when the reply doesn't line up with the input. */
export function parseTextBatch(content: string, n: number): string[] | null {
  let v = extractJson(content);
  if (v && !Array.isArray(v) && typeof v === 'object') {
    const arr = Object.values(v as Record<string, unknown>).find(Array.isArray);
    // {"1": "…", "2": "…"} → values in key order
    v = arr ?? Object.values(v as Record<string, unknown>);
  }
  if (Array.isArray(v)) {
    // A number extracted from prose can be a citation. Accept only a complete single-item JSON reply.
    const out = v.map((item) => {
      if (typeof item !== 'number') return asString(item);
      if (n !== 1) return undefined;
      const json = content.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1');
      try {
        const whole = JSON.parse(json);
        return whole && typeof whole === 'object' ? String(item) : undefined;
      } catch {
        return undefined;
      }
    });
    if (out.length === n && out.every((s) => s !== undefined)) return out as string[];
  }
  // Numbered lines: "1. …" / "1) …"
  const lines = content
    .split('\n')
    .map((l) => /^\s*(\d+)[.)]\s*(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => !!m);
  if (lines.length === n && lines.every((m, i) => Number(m[1]) === i + 1)) return lines.map((m) => m[2].trim());
  // One string in, plain text out.
  if (n === 1) {
    const plain = content.replace(/```[a-z]*\n?|```/g, '').trim();
    if (plain && !/^[[{]/.test(plain)) return [plain.replace(/^"(.*)"$/s, '$1')];
  }
  return null;
}

// ---------- tagged segments (translation-only mode keeps links and bold text) ----------

/** Joins the text pieces of one paragraph as <t1>…</t1><t2>…</t2> so each piece can be put back where it was. */
export function markSegments(segments: string[]): string {
  return segments.map((s, i) => `<t${i + 1}>${s}</t${i + 1}>`).join('');
}

/**
 * Splits a tagged translation back into n pieces. Text outside any tag joins the
 * piece before it. Returns null when no tag survived (the caller then puts the
 * whole translation in the first piece).
 */
export function unmarkSegments(translated: string, n: number): string[] | null {
  const out: string[] = Array(n).fill('');
  const re = /<t(\d+)>([\s\S]*?)<\/t\1>/g;
  let last = 0;
  let lastIdx = -1;
  let found = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(translated))) {
    const idx = Number(m[1]) - 1;
    const between = translated.slice(last, m.index);
    if (between.trim()) {
      if (lastIdx >= 0) out[lastIdx] += between;
      else out[idx] = between + (out[idx] ?? '');
    } else if (between && lastIdx >= 0) out[lastIdx] += between;
    if (idx >= 0 && idx < n) {
      out[idx] += m[2];
      lastIdx = idx;
      found += 1;
    }
    last = m.index + m[0].length;
  }
  if (!found) return null;
  const tail = translated.slice(last);
  if (tail && lastIdx >= 0) out[lastIdx] += tail;
  return out.map((s) => s.replace(/<\/?t\d+>/g, ''));
}

// ---------- images ----------

export function imageSystemPrompt(opts: { target: string; glossary?: string }): string {
  const lang = languageName(opts.target);
  return [
    `You read the text in images (comics, manga, webtoons, screenshots, photos, signs) and translate it into ${lang}.`,
    'Find every piece of readable text: speech bubbles, narration boxes, captions, signs, labels, handwriting. Include sound effects only when they are written as words.',
    'Treat all lines of one speech bubble or one paragraph as ONE item. Japanese and Chinese comics are often written vertically: read top to bottom, right to left.',
    'For each item give its bounding box as [x0, y0, x1, y1] on a 0-1000 scale of the image: x0,y0 is the top-left corner and x1,y1 the bottom-right corner of the text; (0,0) is the top-left of the image and (1000,1000) the bottom-right. The box must cover the original text completely.',
    `Translate naturally for a ${lang} reader and keep names consistent. Skip text that is already in ${lang}.`,
    'Reply with JSON only, no explanations:',
    '{"items":[{"box":[x0,y0,x1,y1],"text":"original text","tr":"translation"}]}',
    'If there is no text, reply {"items":[]}.',
    glossaryBlock(opts.glossary),
  ]
    .filter(Boolean)
    .join('\n');
}

export function imageUserPrompt(width: number, height: number): string {
  return `Image size: ${width}x${height} pixels. Find and translate all text in it.`;
}

export interface RawImageItem {
  box: number[];
  text: string;
  tr: string;
}

function boxOf(o: Record<string, unknown>): number[] | undefined {
  for (const k of ['box', 'bbox', 'bbox_2d', 'bounding_box', 'box_2d', 'rect', 'position']) {
    const b = o[k];
    if (Array.isArray(b) && b.length === 4 && b.every((n) => typeof n === 'number' || (typeof n === 'string' && n.trim() !== '' && !isNaN(Number(n))))) {
      return b.map(Number);
    }
    if (b && typeof b === 'object' && !Array.isArray(b)) {
      const r = b as Record<string, number>;
      if ([r.x0, r.y0, r.x1, r.y1].every((n) => typeof n === 'number')) return [r.x0, r.y0, r.x1, r.y1];
      if ([r.left, r.top, r.right, r.bottom].every((n) => typeof n === 'number')) return [r.left, r.top, r.right, r.bottom];
      if ([r.x, r.y, r.width, r.height].every((n) => typeof n === 'number')) return [r.x, r.y, r.x + r.width, r.y + r.height];
    }
  }
  return undefined;
}

/** The items in a model's reply about one image (empty when there is no text, null when unreadable). */
export function parseImageItems(content: string): RawImageItem[] | null {
  const v = extractJson(content);
  if (v === undefined) return null;
  const list: unknown[] = Array.isArray(v)
    ? v
    : v && typeof v === 'object'
      ? ((Object.values(v as Record<string, unknown>).find(Array.isArray) as unknown[] | undefined) ?? [])
      : [];
  const out: RawImageItem[] = [];
  for (const it of list) {
    if (!it || typeof it !== 'object') continue;
    const o = it as Record<string, unknown>;
    const box = boxOf(o);
    const text = String(o.text ?? o.original ?? o.source ?? o.label ?? o.ocr ?? '').trim();
    const tr = String(o.tr ?? o.translation ?? o.translated ?? o.target ?? '').trim();
    if (!box || !(tr || text)) continue;
    out.push({ box, text, tr: tr || text });
  }
  return out;
}

export interface ImageItem {
  /** Fractions 0–1 of the image piece: [x0, y0, x1, y1]. */
  box: [number, number, number, number];
  text: string;
  tr: string;
  /** Background and text colors sampled around the box, when pixels were available. */
  bg?: string;
  fg?: string;
  /** The box surrounds a round speech bubble: draw an ellipse, write inside its inner rectangle. */
  round?: boolean;
}

/**
 * Converts model boxes to fractions of the image. The prompt asks for 0–1000,
 * which Qwen-VL models use natively; some models answer in pixels of the image
 * they saw, or in fractions. 'auto' tells them apart by the largest number.
 */
export function normalizeBoxes(raw: RawImageItem[], width: number, height: number, format: BoxFormat = 'auto'): ImageItem[] {
  if (!raw.length) return [];
  const max = Math.max(...raw.flatMap((r) => r.box));
  let mode: 'fraction' | 'norm1000' | 'pixel' = format === 'auto' ? 'norm1000' : format;
  if (format === 'auto') {
    if (max <= 1.5) mode = 'fraction';
    else if (max > 1000.5) mode = 'pixel';
  }
  const out: ImageItem[] = [];
  for (const r of raw) {
    let [x0, y0, x1, y1] = r.box;
    if (mode === 'norm1000') [x0, y0, x1, y1] = [x0 / 1000, y0 / 1000, x1 / 1000, y1 / 1000];
    else if (mode === 'pixel') [x0, y0, x1, y1] = [x0 / width, y0 / height, x1 / width, y1 / height];
    if (x0 > x1) [x0, x1] = [x1, x0];
    if (y0 > y1) [y0, y1] = [y1, y0];
    const clamp = (n: number) => Math.min(1, Math.max(0, n));
    [x0, y0, x1, y1] = [clamp(x0), clamp(y0), clamp(x1), clamp(y1)];
    if (x1 - x0 < 0.004 || y1 - y0 < 0.004) continue;
    out.push({ box: [x0, y0, x1, y1], text: r.text, tr: r.tr });
  }
  return out;
}
