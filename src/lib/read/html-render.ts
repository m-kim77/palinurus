/**
 * get_html's output: an element's HTML shortened by structure, never by cutting it at character N.
 * Every tag and attribute name stays; long texts, long attribute values, inline scripts and styles
 * keep their start; runs of look-alike siblings show three; levels below the depth become a comment.
 */
import type { HtmlElement, HtmlNode } from './html-tree';

export const HTML_RULES = {
  /** A text node keeps this many characters. */
  textMax: 200,
  /** An attribute value keeps this many characters. */
  attrMax: 200,
  /** The last resort for an element that does not fit even at depth 0. */
  attrMaxTight: 40,
  /** Inline <script> and <style> keep this much of their content. */
  scriptMax: 500,
  /** Of a run of siblings with the same tag and class, this many are shown. */
  siblingsShown: 3,
} as const;

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const RAW_TEXT_TAGS = new Set(['script', 'style']);
/** Never folded into a run: each one may differ in name, type or value (a hidden input among text inputs). */
const UNFOLDED_TAGS = new Set(['input', 'select', 'textarea', 'button', 'option']);
const INDENT = '  ';

export interface RenderOptions {
  /** Levels of children shown below the element. */
  depth: number;
  attrMax?: number;
}

export interface Rendered {
  html: string;
  /** Something was left out. */
  shortened: boolean;
}

const escapeText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Renders with the given rules; `left` records whether anything was left out. */
class Renderer {
  shortened = false;

  constructor(
    private readonly depth: number,
    private readonly attrMax: number,
  ) {}

  /** The start of a value that is `length` long on the page, and how much is left out. */
  private keep(value: string, length: number, max: number): string {
    if (length <= max && value.length <= max) return value;
    this.shortened = true;
    return `${value.slice(0, max)}…(+${length - Math.min(max, value.length)} chars)`;
  }

  private openTag(e: HtmlElement): string {
    const attrs = e.attrs.map((a) => (a.value === '' && a.length === 0 ? ` ${a.name}` : ` ${a.name}="${escapeAttr(this.keep(a.value, a.length, this.attrMax))}"`)).join('');
    return `<${e.tag}${attrs}>`;
  }

  private runKey(n: HtmlNode): string | undefined {
    if (n.kind !== 'element' || UNFOLDED_TAGS.has(n.tag)) return undefined;
    const cls = n.attrs.find((a) => a.name === 'class')?.value ?? '';
    return `${n.tag}${cls ? ` class="${escapeAttr(cls)}"` : ''}`;
  }

  /** The children as lines, with runs of more than three look-alike siblings folded. */
  private childLines(e: HtmlElement, level: number): string[] {
    const lines: string[] = [];
    const kids = e.children;
    for (let i = 0; i < kids.length; ) {
      const key = this.runKey(kids[i]);
      let end = i + 1;
      while (key && end < kids.length && this.runKey(kids[end]) === key) end++;
      const run = end - i;
      const shown = key && run > HTML_RULES.siblingsShown ? HTML_RULES.siblingsShown : run;
      for (let j = i; j < i + shown; j++) lines.push(this.node(kids[j], level + 1, e.tag));
      if (shown < run) {
        this.shortened = true;
        lines.push(`<!-- ${run - shown} more <${key}> -->`);
      }
      i = end;
    }
    if (e.notRead) {
      this.shortened = true;
      lines.push(`<!-- ${plural(e.notRead, 'more child', 'more children')} not read -->`);
    }
    return lines;
  }

  node(n: HtmlNode, level: number, parentTag = ''): string {
    if (n.kind === 'text') {
      const max = RAW_TEXT_TAGS.has(parentTag) ? HTML_RULES.scriptMax : HTML_RULES.textMax;
      const kept = this.keep(n.text, n.length, max);
      return RAW_TEXT_TAGS.has(parentTag) ? kept : escapeText(kept);
    }
    const open = this.openTag(n);
    if (VOID_TAGS.has(n.tag)) return open;
    const close = `</${n.tag}>`;
    if (!n.childCount) return open + close;
    if (level >= this.depth) {
      this.shortened = true;
      return `${open}<!-- ${plural(n.childCount, 'child', 'children')}, ${n.inner} chars -->${close}`;
    }
    const lines = this.childLines(n, level);
    if (lines.length === 1 && n.children.length === 1 && n.children[0].kind === 'text') return open + lines[0] + close;
    const body = lines.flatMap((l) => l.split('\n')).map((l) => INDENT + l);
    return [open, ...body, close].join('\n');
  }
}

export function renderHtml(node: HtmlElement, opts: RenderOptions): Rendered {
  const r = new Renderer(opts.depth, opts.attrMax ?? HTML_RULES.attrMax);
  const html = r.node(node, 0);
  return { html, shortened: r.shortened };
}

export interface Fitted extends Rendered {
  /** The depth the element is shown to. */
  depthShown: number;
  /** Within the budget; false when even depth 0 with short attribute values is too long. */
  fits: boolean;
}

/**
 * The element within `budget` characters, showing fewer levels until it fits; at depth 0 the
 * attribute values are cut shorter as a last resort; `fits` is false when even that is too long.
 */
export function fitHtml(node: HtmlElement, depth: number, budget: number): Fitted {
  for (let d = depth; d >= 0; d--) {
    const r = renderHtml(node, { depth: d });
    if (r.html.length <= budget) return { ...r, shortened: r.shortened || d < depth, depthShown: d, fits: true };
  }
  const tight = renderHtml(node, { depth: 0, attrMax: HTML_RULES.attrMaxTight });
  return { ...tight, shortened: true, depthShown: 0, fits: tight.html.length <= budget };
}

/**
 * Shares `total` characters among the parts in order: each gets an equal share of what is left,
 * and what one leaves unused goes to those after it.
 */
export function shareBudget(total: number, parts: ((budget: number) => string)[]): string[] {
  const out: string[] = [];
  let left = total;
  parts.forEach((render, i) => {
    const share = Math.max(0, Math.floor(left / (parts.length - i)));
    const text = render(share);
    out.push(text);
    left = Math.max(0, left - text.length);
  });
  return out;
}
