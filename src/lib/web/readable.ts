// A fetched HTML page as text a small model can read: the main content only, with
// headings, lists, tables and links kept in a Markdown-like form.

/** Never content. */
const DROP =
  'script,style,noscript,template,svg,canvas,iframe,frame,frameset,object,embed,video,audio,map,input,select,textarea,dialog,[hidden],[aria-hidden="true"],[role="dialog"],[role="alertdialog"],[role="search"]';
/**
 * Buttons are dropped (Share, Like, Close, menus, dialogs…) except where they carry the
 * content: accordion and FAQ questions, which sit in a heading, <summary> or <dt>, or open a
 * collapsible panel.
 */
const CONTENT_BUTTON =
  'h1 button, h2 button, h3 button, h4 button, h5 button, h6 button, summary button, dt button, button[data-bs-toggle="collapse"], button[data-toggle="collapse"]';
/** Site furniture around the content. */
const FURNITURE = 'nav,aside,[role="navigation"],[role="banner"],[role="contentinfo"],[role="complementary"]';
/** Common clutter inside the content (Wikipedia edit links and footnote marks, cookie banners, skip links). */
const CLUTTER =
  '.mw-editsection,sup.reference,.navbox,.mw-jump-link,.printfooter,.catlinks,#toc,.toc,.vector-page-toolbar,.vector-column-start,.vector-header-container,.vector-dropdown,.mw-portlet-lang,#p-lang-btn,.mw-indicators,#siteSub,#contentSub,#onetrust-banner-sdk,#CybotCookiebotDialog,.cookie-banner,#cookie-banner,.cc-window,.skip-link,.skip-to-content,.sr-only,.visually-hidden';

const MAX_LINKS = 80;
/** Nested-list indentation that survives the whitespace cleanup (becomes two spaces). */
const INDENT = '\u0007';
const MAX_IMAGES = 20;

export interface Readable {
  title: string;
  text: string;
  /** A frame, iframe or meta refresh that holds the real content of a near-empty page (old framesets, Naver blog). */
  follow?: string;
}

const squash = (s: string) => s.replace(/\s+/g, ' ').trim();

function absolute(href: string | null, base: string): string | undefined {
  if (!href) return;
  const h = href.trim();
  if (!h || h.startsWith('#') || /^(javascript|mailto|tel|data|blob):/i.test(h)) return;
  try {
    const u = new URL(h, base);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
    return u.href;
  } catch {
    return;
  }
}

function pageTitle(doc: Document): string {
  return squash(meta(doc, 'property', 'og:title') || doc.title || doc.querySelector('h1')?.textContent || '');
}

/** The frame or redirect target a near-empty page points to. */
function followTarget(doc: Document, base: string): string | undefined {
  const refresh = meta(doc, 'http-equiv', 'refresh');
  const m = refresh && /url\s*=\s*['"]?([^'"\s;]+)/i.exec(refresh);
  if (m) return absolute(m[1], base);
  // Tag managers put an <iframe> in <noscript>; ads and videos are iframes too. Only a frameset's
  // frame or an iframe named as the content (Naver blog's #mainFrame) holds the page.
  const frames = Array.from(doc.querySelectorAll('frame[src], iframe[src]')).filter((f) => !f.closest('noscript'));
  const main = frames.find((f) => /main|content|body|post/i.test(`${f.id} ${f.getAttribute('name') ?? ''}`)) ?? frames.find((f) => f.tagName.toUpperCase() === 'FRAME');
  return main ? absolute(main.getAttribute('src'), base) : undefined;
}

/** The body text from JSON-LD (news sites that render the article with scripts). */
function jsonLdBody(doc: Document): string {
  for (const s of Array.from(doc.querySelectorAll('script[type="application/ld+json"]'))) {
    try {
      const found: string[] = [];
      const visit = (v: unknown) => {
        if (Array.isArray(v)) v.forEach(visit);
        else if (v && typeof v === 'object') {
          const o = v as Record<string, unknown>;
          if (typeof o.articleBody === 'string') found.push(o.articleBody);
          if (o['@graph']) visit(o['@graph']);
        }
      };
      visit(JSON.parse(s.textContent ?? ''));
      if (found.length) return found.join('\n\n');
    } catch {
      // not JSON
    }
  }
  return '';
}

function textLength(el: Element) {
  return squash(el.textContent ?? '').length;
}

function pickRoot(doc: Document): Element {
  const articles = Array.from(doc.querySelectorAll('article'));
  if (articles.length === 1 && textLength(articles[0]) >= 400) return articles[0];
  for (const sel of ['main', '[role="main"]', '#mw-content-text', '#main-content', '#content', '#main', '.post-content', '.entry-content', '.article-body', '#articleBody', '#articeBody', '#newsct_article', '.se-main-container']) {
    const el = doc.querySelector(sel);
    if (el && textLength(el) >= 400) return el;
  }
  return doc.body ?? doc.documentElement;
}

/** A table that lays out the page (old sites, menus) rather than holding data in rows and columns. */
function isLayoutTable(table: Element): boolean {
  if (table.querySelector('table')) return true;
  const rows = Array.from(table.querySelectorAll('tr'));
  if (rows.length < 2 || Math.max(...rows.map((r) => r.children.length)) < 2) return true;
  const cells = Array.from(table.querySelectorAll('td,th'));
  return cells.some((c) => textLength(c) > 300 || c.querySelector('p,div,ul,ol,h1,h2,h3,h4'));
}

/** <meta> by name/property/http-equiv, ignoring case (pages write "Refresh", "Description"). */
function meta(doc: Document, attr: 'name' | 'property' | 'http-equiv', value: string): string {
  const el = Array.from(doc.querySelectorAll(`meta[${attr}]`)).find((m) => m.getAttribute(attr)?.toLowerCase() === value);
  return el?.getAttribute('content') ?? '';
}

const BLOCKS = new Set([
  'ADDRESS', 'ARTICLE', 'BLOCKQUOTE', 'CENTER', 'DD', 'DETAILS', 'DIV', 'DL', 'DT', 'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'HEADER', 'HGROUP', 'MAIN', 'OL', 'SECTION', 'SUMMARY', 'UL', 'TBODY', 'THEAD', 'TFOOT', 'CAPTION',
]);

class Writer {
  links = 0;
  images = 0;
  constructor(private base: string) {}

  /** The text inside el as one line (headings, table cells, captions). */
  inline(el: Node): string {
    return squash(Array.from(el.childNodes, (c) => this.walk(c, false)).join(''));
  }

  walk(node: Node, pre: boolean): string {
    if (node.nodeType === 3) {
      const v = node.nodeValue ?? '';
      return pre ? v : v.replace(/\s+/g, ' ');
    }
    if (node.nodeType !== 1) return '';
    const el = node as Element;
    const tag = el.tagName.toUpperCase();
    const kids = () => Array.from(el.childNodes, (c) => this.walk(c, pre)).join('');
    if (tag === 'BR') return '\n';
    if (tag === 'HR') return '\n\n---\n\n';
    if (/^H[1-6]$/.test(tag)) {
      const text = this.inline(el);
      return text ? `\n\n${'#'.repeat(Number(tag[1]))} ${text}\n\n` : '';
    }
    if (tag === 'PRE') return `\n\n\`\`\`\n${(el.textContent ?? '').replace(/\n+$/, '')}\n\`\`\`\n\n`;
    if (tag === 'P') return `\n\n${kids()}\n\n`;
    if (tag === 'LI') {
      const list = el.parentElement;
      const n = list?.tagName.toUpperCase() === 'OL' ? `${Array.from(list.children).indexOf(el) + 1}. ` : '- ';
      const depth = Math.max(0, countAncestors(el, 'UL,OL') - 1);
      const body = kids().trim();
      // A code block in a list item must keep its fence on a line of its own.
      return `\n${INDENT.repeat(Math.min(depth, 4))}${n}${body.startsWith('```') ? '\n' : ''}${body}\n`;
    }
    if (tag === 'TABLE') return this.table(el, pre);
    if (tag === 'TR' || tag === 'TD' || tag === 'TH') {
      // Only reached inside layout tables: each cell is a block.
      return `\n${kids()}\n`;
    }
    if (tag === 'A') {
      const text = squash(kids());
      const href = absolute(el.getAttribute('href'), this.base);
      if (!href || text.length < 2 || text.length > 120 || this.links >= MAX_LINKS || href.length > 300) return text ? ` ${text} ` : '';
      this.links++;
      return ` [${text.replace(/[[\]]/g, '')}](${href}) `;
    }
    if (tag === 'IMG') {
      const alt = squash(el.getAttribute('alt') ?? '');
      if (alt.length < 4 || this.images >= MAX_IMAGES) return '';
      this.images++;
      return ` (image: ${alt}) `;
    }
    if (tag === 'CODE' && !pre) {
      const text = el.textContent ?? '';
      return text.includes('`') ? text : `\`${text}\``;
    }
    if (BLOCKS.has(tag)) return `\n${kids()}\n`;
    return kids();
  }

  table(el: Element, pre: boolean): string {
    if (isLayoutTable(el)) return `\n${Array.from(el.childNodes, (c) => this.walk(c, pre)).join('')}\n`;
    const rows = Array.from(el.querySelectorAll('tr')).slice(0, 80);
    const lines: string[] = [];
    const caption = el.querySelector('caption');
    if (caption) lines.push(this.inline(caption));
    rows.forEach((tr, i) => {
      const cells = Array.from(tr.children).filter((c) => /^T[DH]$/i.test(c.tagName));
      if (!cells.length) return;
      lines.push(`| ${cells.map((c) => this.inline(c).replace(/\|/g, '/')).join(' | ')} |`);
      if (i === 0 && cells.every((c) => c.tagName.toUpperCase() === 'TH')) lines.push(`|${cells.map(() => ' --- |').join('')}`);
    });
    const more = el.querySelectorAll('tr').length - rows.length;
    if (more > 0) lines.push(`(${more} more rows)`);
    return `\n\n${lines.join('\n')}\n\n`;
  }
}

function countAncestors(el: Element, selector: string) {
  let n = 0;
  for (let p = el.parentElement; p; p = p.parentElement) if (p.matches(selector)) n++;
  return n;
}

const LIST_ITEM = /^\s*(- |\d+\. )/;

/** Collapses the walker's output: trimmed lines, single blank lines, code blocks kept as they are. */
function tidy(raw: string): string {
  const out: string[] = [];
  let inCode = false;
  for (const line of raw.split('\n')) {
    if (line.trim() === '```') {
      inCode = !inCode;
      out.push('```');
      continue;
    }
    if (inCode) {
      out.push(line);
      continue;
    }
    const l = line
      .replace(/[ \t\u00a0]+/g, ' ')
      .trim()
      .replace(/^(\u0007+) ?/, (_m, ind: string) => '  '.repeat(ind.length));
    if (!l && (!out.length || out[out.length - 1] === '')) continue;
    // Items of one list stay together.
    if (LIST_ITEM.test(l) && out[out.length - 1] === '' && LIST_ITEM.test(out[out.length - 2] ?? '')) out.pop();
    out.push(l);
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  return out.join('\n');
}

export function extractReadable(doc: Document, baseUrl: string): Readable {
  const title = pageTitle(doc);
  const base = doc.querySelector('base[href]')?.getAttribute('href');
  const resolvedBase = base ? (absolute(base, baseUrl) ?? baseUrl) : baseUrl;
  const follow = followTarget(doc, resolvedBase);
  const ld = jsonLdBody(doc);
  const description = squash(meta(doc, 'name', 'description') || meta(doc, 'property', 'og:description'));

  doc.querySelectorAll(DROP).forEach((e) => e.remove());
  doc.querySelectorAll(CLUTTER).forEach((e) => e.remove());
  doc.querySelectorAll(FURNITURE).forEach((e) => e.remove());
  // Language switchers: lists of links to the same page in other languages.
  doc.querySelectorAll('ul, ol').forEach((list) => {
    if (list.querySelectorAll(':scope > li > a[hreflang], :scope > li > a[lang]').length >= 5) list.remove();
  });
  // A page header or footer is furniture; an article's own header (title, byline) is content.
  // A page header or footer is furniture; a section's own header (its heading and intro) or a
  // quote's footer (who said it) is content.
  doc.querySelectorAll('header, footer').forEach((e) => {
    if (!e.parentElement?.closest('article, main, section, aside, nav, blockquote, figure, [role="main"]')) e.remove();
  });
  doc.querySelectorAll('button').forEach((b) => {
    if (!b.matches(CONTENT_BUTTON)) b.remove();
  });

  const root = pickRoot(doc);
  let text = tidy(new Writer(resolvedBase).walk(root, false));
  if (text.length < 300 && ld.length > text.length) text = tidy(ld);
  if (text.length < 300 && description && !text.includes(description)) text = text ? `${description}\n\n${text}` : description;
  return { title, text, follow: text.length < 200 ? follow : undefined };
}
