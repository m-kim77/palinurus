/**
 * Functions injected into the page for the check_links and
 * check_accessibility tools. Like injected.ts, each must be self-contained
 * (serialized with Function.toString()).
 */

export interface PageLink {
  href: string;
  text: string;
}

/** Every http(s) link on the page, deduplicated (hash removed), with its visible text. */
export function collectLinks(): { origin: string; links: PageLink[] } {
  const seen = new Map<string, string>();
  const clean = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 60);
  const walk = (root: Document | ShadowRoot) => {
    root.querySelectorAll('a[href], area[href]').forEach((a) => {
      const raw = a.getAttribute('href') || '';
      if (/^(javascript:|mailto:|tel:|#|data:|blob:)/i.test(raw)) return;
      let url: URL;
      try {
        url = new URL(raw, location.href);
      } catch {
        return;
      }
      if (!/^https?:$/.test(url.protocol)) return;
      url.hash = '';
      const key = url.href;
      if (!seen.has(key)) seen.set(key, clean((a as HTMLElement).innerText || a.getAttribute('aria-label') || a.getAttribute('title') || a.querySelector('img')?.getAttribute('alt') || ''));
    });
    root.querySelectorAll('*').forEach((el) => {
      if ((el as HTMLElement).shadowRoot) walk((el as HTMLElement).shadowRoot!);
    });
  };
  walk(document);
  return { origin: location.origin, links: [...seen].map(([href, text]) => ({ href, text })) };
}

export interface A11yIssue {
  type: string;
  element: string;
  detail: string;
}

export interface A11yReport {
  issues: A11yIssue[];
  counts: Record<string, number>;
  checkedText: number;
  lang: string;
  headings: string[];
}

/** A quick accessibility audit: labels, names, alt text, headings, contrast, ids, tabindex, iframes. */
export function a11yAudit(): A11yReport {
  const issues: A11yIssue[] = [];
  const counts: Record<string, number> = {};
  const MAX_PER_TYPE = 8;
  const add = (type: string, el: Element | null, detail: string) => {
    counts[type] = (counts[type] ?? 0) + 1;
    if (counts[type] > MAX_PER_TYPE) return;
    issues.push({ type, element: el ? describe(el) : '', detail });
  };
  const clean = (s: string | null | undefined, max = 50) => {
    const t = (s ?? '').replace(/\s+/g, ' ').trim();
    return t.length > max ? t.slice(0, max - 1) + '…' : t;
  };
  const describe = (el: Element) => {
    const tag = el.tagName.toLowerCase();
    // The attribute: on a form, `el.id` can be an <input name="id"> inside it.
    const idAttr = el.getAttribute('id');
    const id = idAttr ? `#${idAttr}` : '';
    const cls = typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : '';
    const text = clean((el as HTMLElement).innerText || el.getAttribute('alt') || el.getAttribute('placeholder') || '', 30);
    return `<${tag}${id}${cls}>${text ? ` "${text}"` : ''}`;
  };
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const st = getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none';
  };
  const textOfIds = (ids: string | null) =>
    (ids ?? '')
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ');

  // Language and headings
  const lang = document.documentElement.getAttribute('lang') ?? '';
  if (!lang) add('missing-lang', document.documentElement, '<html> has no lang attribute');
  const headings = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')].filter(visible);
  const levels = headings.map((h) => Number(h.tagName[1]));
  if (!levels.includes(1)) add('no-h1', null, 'The page has no <h1>');
  for (let i = 1; i < levels.length; i++) {
    if (levels[i] > levels[i - 1] + 1) add('heading-skip', headings[i], `h${levels[i - 1]} is followed by h${levels[i]}`);
  }

  // Images
  document.querySelectorAll('img').forEach((img) => {
    if (!visible(img)) return;
    if (!img.hasAttribute('alt') && img.getAttribute('role') !== 'presentation' && !img.getAttribute('aria-label')) add('img-no-alt', img, `src=${clean(img.getAttribute('src'), 60)}`);
  });

  // Form controls without a label
  document.querySelectorAll('input,select,textarea').forEach((el) => {
    const input = el as HTMLInputElement;
    const t = (input.type || 'text').toLowerCase();
    if (['hidden', 'submit', 'button', 'reset', 'image'].includes(t) || !visible(el)) return;
    const labelled =
      (input.labels && input.labels.length > 0) ||
      !!el.getAttribute('aria-label') ||
      !!clean(textOfIds(el.getAttribute('aria-labelledby'))) ||
      !!el.getAttribute('title');
    if (!labelled) add('input-no-label', el, input.placeholder ? `only a placeholder ("${clean(input.placeholder, 30)}")` : 'no <label>, aria-label or title');
  });

  // Buttons and links without an accessible name
  document.querySelectorAll('button,[role=button],a[href],[role=link]').forEach((el) => {
    if (!visible(el)) return;
    const name =
      clean((el as HTMLElement).innerText) ||
      clean(el.getAttribute('aria-label')) ||
      clean(textOfIds(el.getAttribute('aria-labelledby'))) ||
      clean(el.getAttribute('title')) ||
      clean(el.querySelector('img[alt], svg[aria-label], [title]')?.getAttribute('alt') || el.querySelector('svg[aria-label]')?.getAttribute('aria-label') || el.querySelector('[title]')?.getAttribute('title')) ||
      clean((el as HTMLInputElement).value);
    if (!name) add('control-no-name', el, el.tagName === 'A' ? `href=${clean(el.getAttribute('href'), 50)}` : 'no text, aria-label or title');
    else if (el.tagName === 'A' && /^(here|click here|more|read more|link|여기|여기를 클릭|더보기|자세히|자세히 보기|바로가기)$/i.test(name)) add('link-generic-text', el, `link text "${name}" says nothing about the target`);
  });

  // Duplicate ids, positive tabindex, iframes without a title
  const ids = new Map<string, number>();
  document.querySelectorAll('[id]').forEach((el) => ids.set(el.id, (ids.get(el.id) ?? 0) + 1));
  for (const [id, n] of ids) if (n > 1) add('duplicate-id', document.getElementById(id), `id="${id}" is used ${n} times`);
  document.querySelectorAll('[tabindex]').forEach((el) => {
    if (Number(el.getAttribute('tabindex')) > 0) add('positive-tabindex', el, `tabindex=${el.getAttribute('tabindex')} breaks the natural focus order`);
  });
  document.querySelectorAll('iframe').forEach((f) => {
    if (visible(f) && !f.getAttribute('title') && !f.getAttribute('aria-label')) add('iframe-no-title', f, `src=${clean(f.getAttribute('src'), 60)}`);
  });

  // Text contrast (approximation: nearest opaque background-color, WCAG AA 4.5:1 / 3:1 for large text)
  const parse = (c: string): [number, number, number, number] | null => {
    const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/.exec(c);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])] : null;
  };
  const lum = ([r, g, b]: number[]) => {
    const f = (v: number) => {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const bgOf = (el: Element): number[] => {
    let cur: Element | null = el;
    while (cur) {
      const c = parse(getComputedStyle(cur).backgroundColor);
      if (c && c[3] >= 0.99) return c;
      cur = cur.parentElement;
    }
    return [255, 255, 255, 1];
  };
  let checkedText = 0;
  const textEls = [...document.body.querySelectorAll('p,span,a,li,td,th,h1,h2,h3,h4,h5,h6,label,button,div,small,strong,em')].filter(
    (el) => visible(el) && [...el.childNodes].some((n) => n.nodeType === 3 && (n.nodeValue ?? '').trim().length > 2),
  );
  const seenRatio = new Set<string>();
  for (const el of textEls.slice(0, 400)) {
    const st = getComputedStyle(el);
    const fg = parse(st.color);
    if (!fg || fg[3] < 0.99) continue;
    checkedText++;
    const bg = bgOf(el);
    const l1 = lum(fg);
    const l2 = lum(bg);
    const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    const size = parseFloat(st.fontSize);
    const bold = Number(st.fontWeight) >= 700;
    const large = size >= 24 || (size >= 18.66 && bold);
    const need = large ? 3 : 4.5;
    if (ratio < need) {
      const key = `${st.color}|${bg.join(',')}`;
      if (seenRatio.has(key)) {
        counts['low-contrast'] = (counts['low-contrast'] ?? 0) + 1;
        continue;
      }
      seenRatio.add(key);
      add('low-contrast', el, `${ratio.toFixed(2)}:1 (needs ${need}:1) text ${st.color} on rgb(${bg.slice(0, 3).join(', ')})`);
    }
  }
  return { issues, counts, checkedText, lang, headings: headings.slice(0, 12).map((h) => `${h.tagName.toLowerCase()} ${clean((h as HTMLElement).innerText, 40)}`) };
}
