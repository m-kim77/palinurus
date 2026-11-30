/**
 * Functions in this file are injected into web pages with
 * chrome.scripting.executeScript({ func }). They are serialized with
 * Function.toString(), so each must be fully self-contained: no imports, no
 * references to anything outside its own body.
 *
 * Element references are kept in the extension's isolated world
 * (window.__bp), which persists between executeScript calls on the same
 * document, so the page itself never sees them.
 */

/** What a ref pointed at, kept per snapshot so an action can be replayed by role/name/test id. */
export interface ElementMeta {
  role: string;
  name: string;
  tag: string;
  inputType?: string;
  hint?: string;
  /** The attribute `hint` came from: data-testid, data-test, data-cy, data-qa, id, name or class. */
  hintAttr?: string;
  /** Position among the snapshot's elements with the same role and name, when there are several. */
  nth?: number;
  /** Position among the elements sharing the same hint attribute and value, when there are several. */
  hintNth?: number;
  /** The same-origin iframes the element is inside, outermost first, as selectors in their parent document. */
  frames?: string[];
}

export interface SnapshotElement {
  ref: number;
  role: string;
  name: string;
  /** Special input types (time, date, email, number…) so the model knows the expected format. */
  inputType?: string;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  expanded?: boolean;
  href?: string;
  options?: string[];
  /** id / data-testid / class for controls whose accessible name is empty or meaningless ("1", "×"). */
  hint?: string;
  inView: boolean;
}

export interface PageSnapshot {
  url: string;
  title: string;
  scrollY: number;
  scrollHeight: number;
  viewportHeight: number;
  viewportWidth: number;
  elements: SnapshotElement[];
  omitted: number;
  text: string;
  textTruncated: boolean;
  focused?: number;
}

export function domSnapshot(opts: { maxElements: number; maxOffscreen: number; maxText: number }): PageSnapshot {
  const W = window as any;
  const refs: WeakRef<Element>[] = [];
  const meta: ElementMeta[] = [];
  W.__bp = { refs, meta };

  const SELECTOR = [
    'a[href]', 'button', 'input:not([type=hidden])', 'select', 'textarea', 'summary', 'label[for]',
    '[role=button]', '[role=link]', '[role=checkbox]', '[role=radio]', '[role=tab]', '[role=menuitem]',
    '[role=menuitemcheckbox]', '[role=option]', '[role=switch]', '[role=combobox]', '[role=textbox]',
    '[role=searchbox]', '[role=slider]', '[role=treeitem]', '[contenteditable=""]', '[contenteditable=true]',
    '[onclick]', '[tabindex]:not([tabindex="-1"])', 'img',
  ].join(',');

  const clean = (s: string | null | undefined, max = 60) => {
    const t = (s ?? '').replace(/\s+/g, ' ').trim();
    return t.length > max ? t.slice(0, max - 1) + '…' : t;
  };

  // Same-origin iframes are part of the page: their elements are listed with
  // coordinates in the top viewport (frame offset added) and clipped to the
  // frame's box, and their text is included. Cross-origin frames stay opaque.
  interface Frame {
    dx: number;
    dy: number;
    clip: { left: number; top: number; right: number; bottom: number };
  }
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const frames = new Map<Document, Frame>();
  frames.set(document, { dx: 0, dy: 0, clip: { left: -1e9, top: -1e9, right: 1e9, bottom: 1e9 } });
  const frameOf = (el: Element): Frame => frames.get(el.ownerDocument) ?? frames.get(document)!;
  const rectOf = (el: Element) => {
    const r = el.getBoundingClientRect();
    const f = frameOf(el);
    return { left: r.left + f.dx, top: r.top + f.dy, right: r.right + f.dx, bottom: r.bottom + f.dy, width: r.width, height: r.height };
  };
  const styleOf = (el: Element) => (el.ownerDocument.defaultView ?? window).getComputedStyle(el);
  const frameDoc = (el: Element): Document | null => {
    if (el.tagName !== 'IFRAME' && el.tagName !== 'FRAME') return null;
    try {
      const d = (el as HTMLIFrameElement).contentDocument;
      return d && d.body ? d : null;
    } catch {
      return null;
    }
  };

  /** Selectors of the iframes around el, outermost first: id, name, title or src, else its position. */
  const framePath = (el: Element): string[] => {
    const path: string[] = [];
    for (let doc = el.ownerDocument; doc !== document; ) {
      const fe = doc.defaultView?.frameElement;
      if (!fe) break;
      const tag = fe.tagName.toLowerCase();
      const attr = (['id', 'name', 'title', 'src'] as const).find((a) => fe.getAttribute(a));
      const esc = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      let sel = attr ? `${tag}[${attr}="${esc(fe.getAttribute(attr)!)}"]` : tag;
      const same = Array.from(fe.ownerDocument.querySelectorAll(sel));
      if (same.length > 1) sel += ` >> nth=${same.indexOf(fe)}`;
      path.unshift(sel);
      doc = fe.ownerDocument;
    }
    return path;
  };

  const isVisible = (el: Element) => {
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return false;
    const st = styleOf(el);
    if (st.visibility === 'hidden' || st.display === 'none' || Number(st.opacity) === 0) return false;
    return true;
  };

  const textOf = (doc: Document, id: string) => {
    const el = doc.getElementById(id);
    return el ? (el as HTMLElement).innerText || el.textContent || '' : '';
  };

  const roleOf = (el: Element): string => {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'label') return 'label';
    if (tag === 'img') return 'image';
    if (tag === 'input') {
      const t = ((el as HTMLInputElement).type || 'text').toLowerCase();
      if (['button', 'submit', 'reset', 'image'].includes(t)) return 'button';
      if (t === 'checkbox' || t === 'radio') return t;
      if (t === 'range') return 'slider';
      if (t === 'search') return 'searchbox';
      if (t === 'file') return 'file-input';
      return 'textbox';
    }
    if ((el as HTMLElement).isContentEditable) return 'textbox';
    return 'clickable';
  };

  const nameOf = (el: Element): string => {
    const aria = el.getAttribute('aria-label');
    if (aria) return clean(aria);
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const t = by.split(/\s+/).map((id) => textOf(el.ownerDocument, id)).join(' ');
      if (clean(t)) return clean(t);
    }
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      const input = el as HTMLInputElement;
      const labels = input.labels
        ? Array.from(input.labels)
            .map((l) => {
              let txt = clean(l.innerText);
              // A label wrapping the control also renders the control's own text (a select's option list); drop it.
              const own = l.contains(el) ? clean((el as HTMLElement).innerText) : '';
              if (own && txt.includes(own)) txt = clean(txt.replace(own, ' '));
              return txt;
            })
            .join(' ')
        : '';
      if (clean(labels)) return clean(labels);
      if (['button', 'submit', 'reset'].includes(input.type) && input.value) return clean(input.value);
      const ph = input.getAttribute('placeholder') || input.getAttribute('title') || input.getAttribute('name') || input.getAttribute('alt');
      if (ph) return clean(ph);
      // An unlabeled select/textarea has no name; its option list or content is not one.
      if (tag === 'select' || tag === 'textarea') return '';
    }
    const inner = clean((el as HTMLElement).innerText);
    if (inner) return inner;
    const t = el.getAttribute('title') || el.getAttribute('alt');
    if (t) return clean(t);
    const img = el.querySelector('img[alt], svg[aria-label], [title]');
    if (img) return clean(img.getAttribute('alt') || img.getAttribute('aria-label') || img.getAttribute('title'));
    if (tag === 'img') {
      const src = el.getAttribute('src') || '';
      if (!src.startsWith('data:')) return clean(src.split(/[?#]/)[0].split('/').pop() || '', 40);
    }
    return '';
  };

  // Apps often identify controls by test ids or ids where the visible name is useless
  // ("1" on a cart badge, "×" on a close button); pass that on for such elements.
  const hintPair = (el: Element): { attr: string; value: string } | undefined => {
    for (const a of ['data-testid', 'data-test', 'data-cy', 'data-qa', 'id', 'name']) {
      const v = el.getAttribute(a);
      if (v && /[a-z]/i.test(v) && v.length <= 40) return { attr: a, value: v };
    }
    const c = (el.getAttribute('class') ?? '')
      .split(/\s+/)
      .find((c) => c.length >= 4 && c.length <= 40 && /^[a-z][\w-]*$/i.test(c) && !/^(active|selected|flex|row|col|item|wrapper|container|button|link)$/i.test(c));
    return c ? { attr: 'class', value: c } : undefined;
  };
  const hintOf = (el: Element): string | undefined => hintPair(el)?.value;

  // Collect candidates in document order, descending into open shadow roots and same-origin frames.
  const found: Element[] = [];
  const frameDocs: Document[] = [];
  const walk = (root: Document | ShadowRoot | Element) => {
    root.querySelectorAll('*').forEach((el) => {
      if (el.matches(SELECTOR)) found.push(el);
      if ((el as HTMLElement).shadowRoot) walk((el as HTMLElement).shadowRoot!);
      const doc = frameDoc(el);
      if (doc && !frames.has(doc) && frames.size < 12 && isVisible(el)) {
        const r = rectOf(el);
        const parent = frameOf(el);
        const left = r.left + (el as HTMLElement).clientLeft;
        const top = r.top + (el as HTMLElement).clientTop;
        frames.set(doc, {
          dx: left,
          dy: top,
          clip: {
            left: Math.max(parent.clip.left, left),
            top: Math.max(parent.clip.top, top),
            right: Math.min(parent.clip.right, r.right),
            bottom: Math.min(parent.clip.bottom, r.bottom),
          },
        });
        frameDocs.push(doc);
        walk(doc);
      }
    });
  };
  walk(document);

  const seen = new Set<Element>();
  const items: { el: Element; inView: boolean }[] = [];
  let images = 0;
  for (const el of found) {
    if (seen.has(el)) continue;
    if (!isVisible(el)) continue;
    // Images are hover/click targets too (avatars, product photos) but only labelled or sizable ones, and not too many.
    if (el.tagName === 'IMG') {
      const r0 = el.getBoundingClientRect();
      const labelled = !!(el.getAttribute('alt') || el.getAttribute('title'));
      if ((!labelled && (r0.width < 80 || r0.height < 80)) || images >= 12) continue;
      if (el.parentElement?.closest('a[href],button,[role=button],[role=link]')) continue;
      images++;
    }
    // Skip elements nested in a link/button that is already listed — they act as one control.
    const parentControl = el.parentElement?.closest('a[href],button,[role=button],[role=link]');
    if (parentControl && seen.has(parentControl) && !el.matches('input,select,textarea')) continue;
    // Skip label[for] whose control is itself listed.
    if (el.tagName === 'LABEL') {
      const ctl = (el as HTMLLabelElement).control;
      if (ctl && isVisible(ctl)) continue;
    }
    seen.add(el);
    const r = rectOf(el);
    const c = frameOf(el).clip;
    const inView = r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw && r.bottom > c.top && r.top < c.bottom && r.right > c.left && r.left < c.right;
    items.push({ el, inView });
  }

  // Keep everything in the viewport, then the off-screen elements nearest to it.
  const inViewItems = items.filter((i) => i.inView);
  const distance = (el: Element) => {
    const r = rectOf(el);
    return r.bottom < 0 ? -r.bottom : r.top > vh ? r.top - vh : 0;
  };
  const offItems = items
    .filter((i) => !i.inView)
    .map((i) => ({ i, d: distance(i.el) }))
    .sort((a, b) => a.d - b.d)
    .map((x) => x.i);
  const budget = Math.max(0, Math.min(opts.maxOffscreen, opts.maxElements - inViewItems.length));
  const keep = new Set([...inViewItems.slice(0, opts.maxElements), ...offItems.slice(0, budget)].map((i) => i.el));
  const omitted = items.length - keep.size;

  // The focused element, looking through shadow roots and same-origin frames.
  let active: Element | null = document.activeElement;
  for (let i = 0; i < 10 && active; i++) {
    if (active.shadowRoot?.activeElement) {
      active = active.shadowRoot.activeElement;
      continue;
    }
    const d = frameDoc(active);
    if (d && d.activeElement && d.activeElement !== d.body) {
      active = d.activeElement;
      continue;
    }
    break;
  }

  const elements: SnapshotElement[] = [];
  let focused: number | undefined;
  for (const { el, inView } of items) {
    if (!keep.has(el)) continue;
    refs.push(new WeakRef(el));
    const ref = refs.length;
    const role = roleOf(el);
    const entry: SnapshotElement = { ref, role, name: nameOf(el), inView };
    const tag = el.tagName.toLowerCase();
    const hp = hintPair(el);
    const path = framePath(el);
    meta.push({ role, name: entry.name, tag, hint: hp?.value, hintAttr: hp?.attr, inputType: tag === 'input' ? (el as HTMLInputElement).type.toLowerCase() : undefined, ...(path.length ? { frames: path } : {}) });
    if (tag === 'input' || tag === 'textarea') {
      const input = el as HTMLInputElement;
      const t = (input.type || 'text').toLowerCase();
      if (tag === 'input' && !['text', 'search', 'checkbox', 'radio', 'button', 'submit', 'reset', 'image'].includes(t)) entry.inputType = t;
      if (input.type === 'checkbox' || input.type === 'radio') entry.checked = input.checked;
      else if (!['button', 'submit', 'reset', 'image', 'file'].includes(input.type)) {
        entry.value = input.type === 'password' ? (input.value ? '••••' : '') : clean(input.value, 60);
      }
    } else if (tag === 'select') {
      const sel = el as HTMLSelectElement;
      entry.value = clean(sel.selectedOptions[0]?.text ?? '', 60);
      entry.options = Array.from(sel.options).slice(0, 15).map((o) => clean(o.text, 40));
    } else if ((el as HTMLElement).isContentEditable) {
      entry.value = clean((el as HTMLElement).innerText, 60);
    }
    const ariaChecked = el.getAttribute('aria-checked');
    if (ariaChecked) entry.checked = ariaChecked === 'true';
    if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') entry.disabled = true;
    const exp = el.getAttribute('aria-expanded');
    if (exp) entry.expanded = exp === 'true';
    if (tag === 'a') {
      const href = el.getAttribute('href') || '';
      if (href && !href.startsWith('javascript:') && !href.startsWith('#')) entry.href = clean(href, 50);
    }
    if (!entry.name || entry.name.length <= 2 || /^\d+$/.test(entry.name)) {
      const h = hintOf(el);
      if (h) entry.hint = h;
    }
    if (el === active) focused = ref;
    elements.push(entry);
  }
  // Which of several same-looking elements an action hit ("Add to cart" ×6), for replay by locator.
  const byName = new Map<string, number[]>();
  const byHint = new Map<string, number[]>();
  meta.forEach((m, i) => {
    // Positions count within the element's own frame, where its replay locator looks.
    const f = (m.frames ?? []).join(' > ');
    const k = `${f}|${m.role}|${m.name}`;
    (byName.get(k) ?? byName.set(k, []).get(k)!).push(i);
    if (m.hintAttr && m.hint) {
      const h = `${f}|${m.hintAttr}|${m.hint}`;
      (byHint.get(h) ?? byHint.set(h, []).get(h)!).push(i);
    }
  });
  for (const list of byName.values()) if (list.length > 1) list.forEach((i, n) => (meta[i].nth = n));
  for (const list of byHint.values()) if (list.length > 1) list.forEach((i, n) => (meta[i].hintNth = n));

  // Text near the viewport (what the user is looking at), not the top of the document.
  // Main content (main/article) comes first so it isn't buried under menus and sidebars.
  const top = -vh * 0.25;
  const bottom = vh * 1.5;
  let truncated = false;
  const blockCache = new Map<Element, Element>();
  // Nearest ancestor that starts a new line (so inline links don't break sentences).
  const blockOf = (el: Element): Element => {
    const cached = blockCache.get(el);
    if (cached) return cached;
    let cur: Element = el;
    while (cur.parentElement && /^inline/.test(styleOf(cur).display)) cur = cur.parentElement;
    blockCache.set(el, cur);
    return cur;
  };
  const collect = (root: Node, skip: Element | null, budget: number) => {
    const chunks: string[] = [];
    let total = 0;
    const doc = root.ownerDocument ?? (root as Document);
    const f = frames.get(doc) ?? frames.get(document)!;
    const tw = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        const p = n.parentElement;
        if (!p || !n.nodeValue || !n.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'].includes(p.tagName)) return NodeFilter.FILTER_REJECT;
        if (skip && skip.contains(p)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let lastParent: Element | null = null;
    let lastBlock: Element | null = null;
    for (let n = tw.nextNode(); n; n = tw.nextNode()) {
      const p = n.parentElement!;
      const r = p.getBoundingClientRect();
      if (r.bottom + f.dy < top || r.top + f.dy > bottom || r.width < 1 || r.height < 1) continue;
      if (p !== lastParent && !isVisible(p)) continue;
      const t = n.nodeValue!.replace(/\s+/g, ' ').trim();
      if (!t) continue;
      const blk = blockOf(p);
      const block = blk !== lastBlock;
      lastBlock = blk;
      lastParent = p;
      if (total + t.length > budget) {
        truncated = true;
        break;
      }
      chunks.push((block && chunks.length ? '\n' : ' ') + t);
      total += t.length + 1;
    }
    return chunks.join('').replace(/^ /, '').replace(/ *\n */g, '\n').replace(/\n{2,}/g, '\n');
  };
  const body = document.body ?? document.documentElement;
  const mainEl = document.querySelector('main, [role=main], article, #content, #main') as HTMLElement | null;
  let viewText: string;
  if (mainEl && mainEl !== body) {
    const mainText = collect(mainEl, null, opts.maxText);
    const rest = collect(body, mainEl, Math.max(300, opts.maxText - mainText.length));
    viewText = mainText + (rest ? `\n[outside main content]\n${rest}` : '');
  } else {
    viewText = collect(body, null, opts.maxText);
  }
  for (const doc of frameDocs) {
    const left = Math.max(300, opts.maxText - viewText.length);
    const t = collect(doc.body, null, left);
    if (t) viewText += `\n[iframe]\n${t}`;
  }
  return {
    url: location.href,
    title: document.title,
    scrollY: Math.round(window.scrollY),
    scrollHeight: Math.round(document.documentElement.scrollHeight),
    viewportHeight: vh,
    viewportWidth: vw,
    elements,
    omitted,
    text: viewText,
    textTruncated: truncated,
    focused,
  };
}

export interface ElementPoint {
  ok: boolean;
  error?: string;
  x?: number;
  y?: number;
  tag?: string;
  covered?: string;
  target?: ElementMeta;
}

/** Scrolls the referenced element into view and returns its center point (top-viewport coordinates). */
/**
 * Where clicking [ref] would send the page: the address of the link it is in, or the form
 * action of a submit button. Empty when it is neither (the click may still navigate by script).
 */
export function navTargetOf(ref: number): string {
  const W = window as any;
  const el: Element | undefined = W.__bp?.refs?.[ref - 1]?.deref();
  if (!el || !el.isConnected) return '';
  const link = el.closest('a[href], area[href]') as HTMLAnchorElement | null;
  if (link) return link.href;
  const btn = el.closest('button, input') as HTMLButtonElement | HTMLInputElement | null;
  if (btn?.form && (btn.type === 'submit' || btn.type === 'image')) return btn.formAction || btn.form.action;
  return '';
}

export function locateRef(ref: number, highlight: boolean): ElementPoint {
  const W = window as any;
  const el: Element | undefined = W.__bp?.refs?.[ref - 1]?.deref();
  if (!el || !el.isConnected) {
    return { ok: false, error: `ref ${ref} not found on the current page. Call get_page to get fresh refs.` };
  }
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as ScrollBehavior });
  // Offset of the element's frame in the top viewport (same-origin iframes).
  let dx = 0;
  let dy = 0;
  for (let doc = el.ownerDocument; doc !== document; ) {
    const fe = doc.defaultView?.frameElement as HTMLElement | null;
    if (!fe) break;
    const fr = fe.getBoundingClientRect();
    dx += fr.left + fe.clientLeft;
    dy += fr.top + fe.clientTop;
    doc = fe.ownerDocument;
  }
  const r = el.getBoundingClientRect();
  const x = Math.round(r.left + dx + r.width / 2);
  const y = Math.round(r.top + dy + Math.min(r.height / 2, 20));
  let covered: string | undefined;
  // Walk from the top document down through shadow roots and frames to the element at the point.
  let top: Element | null = document.elementFromPoint(x, y);
  let px = x;
  let py = y;
  for (let i = 0; top && i < 12; i++) {
    if (top.shadowRoot) {
      const inner = top.shadowRoot.elementFromPoint(px, py);
      if (!inner || inner === top) break;
      top = inner;
      continue;
    }
    if (top.tagName === 'IFRAME' || top.tagName === 'FRAME') {
      let d: Document | null = null;
      try {
        d = (top as HTMLIFrameElement).contentDocument;
      } catch {
        d = null;
      }
      if (!d) break;
      const fr = top.getBoundingClientRect();
      px -= fr.left + (top as HTMLElement).clientLeft;
      py -= fr.top + (top as HTMLElement).clientTop;
      const inner = d.elementFromPoint(px, py);
      if (!inner) break;
      top = inner;
      continue;
    }
    break;
  }
  if (top && top !== el && !el.contains(top) && !top.contains(el)) {
    covered = `${top.tagName.toLowerCase()}${top.id ? '#' + top.id : ''}`;
  }
  if (highlight) {
    const box = document.createElement('div');
    box.setAttribute('data-browser-pilot', 'highlight');
    Object.assign(box.style, {
      position: 'fixed', left: r.left + dx - 3 + 'px', top: r.top + dy - 3 + 'px', width: r.width + 6 + 'px',
      height: r.height + 6 + 'px', border: '2px solid #ff5a1f', borderRadius: '4px', background: 'rgba(255,90,31,0.12)',
      zIndex: '2147483647', pointerEvents: 'none', transition: 'opacity .4s',
    });
    document.documentElement.appendChild(box);
    setTimeout(() => (box.style.opacity = '0'), 700);
    setTimeout(() => box.remove(), 1200);
  }
  return { ok: true, x, y, tag: el.tagName.toLowerCase(), covered, target: W.__bp?.meta?.[ref - 1] };
}

/**
 * If clicking/submitting this element would open a new tab (target=_blank on
 * the link, form, button or <base>), make it navigate this tab instead. The
 * agent stays on its tab and the user's view isn't switched to a new tab.
 */
export function keepInTab(ref: number): boolean {
  const W = window as any;
  const el = W.__bp?.refs?.[ref - 1]?.deref() as HTMLElement | undefined;
  if (!el) return false;
  const opensNew = (t: string | null | undefined) => !!t && !/^_(self|parent|top)$/i.test(t);
  const baseTarget = document.querySelector('base[target]')?.getAttribute('target');
  let changed = false;
  const link = el.closest('a[href], area[href]') as HTMLAnchorElement | null;
  if (link && opensNew(link.getAttribute('target') || baseTarget)) {
    link.target = '_self';
    changed = true;
  }
  const button = el.closest('button, input[type=submit], input[type=image]') as HTMLButtonElement | null;
  if (button && opensNew(button.getAttribute('formtarget'))) {
    button.formTarget = '_self';
    changed = true;
  }
  const form = (el as HTMLInputElement).form ?? el.closest('form');
  if (form && opensNew(form.getAttribute('target') || baseTarget)) {
    form.target = '_self';
    changed = true;
  }
  return changed;
}

/** Selects the existing content of an editable element so typing replaces it. */
export function selectContents(ref: number): boolean {
  const W = window as any;
  let el = W.__bp?.refs?.[ref - 1]?.deref() as HTMLElement | undefined;
  if (!el) return false;
  // Tag checks rather than instanceof: elements inside same-origin iframes come from another realm.
  const isText = (n: Element | null): n is HTMLInputElement | HTMLTextAreaElement => !!n && (n.tagName === 'INPUT' || n.tagName === 'TEXTAREA');
  const isField = (n: Element | null) => isText(n) || !!(n as HTMLElement | null)?.isContentEditable;
  // A wrapper (role=textbox/combobox around the real input): the click focused the real field.
  if (!isField(el)) {
    let a: Element | null = document.activeElement;
    for (let i = 0; i < 10 && a; i++) {
      if (a.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
      else if ((a.tagName === 'IFRAME' || a.tagName === 'FRAME') && (a as HTMLIFrameElement).contentDocument?.activeElement) a = (a as HTMLIFrameElement).contentDocument!.activeElement;
      else break;
    }
    if (isField(a)) el = a as HTMLElement;
  }
  if (isText(el)) {
    el.focus();
    try {
      el.select();
    } catch {
      /* some input types don't support select() */
    }
    return true;
  }
  if (el.isContentEditable) {
    el.focus();
    const doc = el.ownerDocument;
    const range = doc.createRange();
    range.selectNodeContents(el);
    const sel = doc.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    return true;
  }
  return false;
}

export function selectOption(ref: number, option: string): { ok: boolean; error?: string; selected?: string; value?: string; target?: ElementMeta } {
  const W = window as any;
  const el = W.__bp?.refs?.[ref - 1]?.deref() as HTMLSelectElement | undefined;
  if (!el || el.tagName !== 'SELECT') return { ok: false, error: `ref ${ref} is not a <select>. Click it instead.` };
  const wanted = option.trim().toLowerCase();
  const opt =
    Array.from(el.options).find((o) => o.value.toLowerCase() === wanted || o.text.trim().toLowerCase() === wanted) ||
    Array.from(el.options).find((o) => o.text.toLowerCase().includes(wanted));
  if (!opt) return { ok: false, error: `No option matching "${option}". Options: ${Array.from(el.options).map((o) => o.text.trim()).join(', ')}` };
  el.value = opt.value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true, selected: opt.text.trim(), value: opt.value, target: W.__bp?.meta?.[ref - 1] };
}

/**
 * What submitting the form of [ref] (or of the focused element, for ref 0) would press: the default
 * submit button's name plus the form's own label, id and action. Empty outside a form.
 */
export function formSubmitLabel(ref: number): string {
  const W = window as any;
  let el: Element | null | undefined = ref > 0 ? W.__bp?.refs?.[ref - 1]?.deref() : null;
  if (!el) {
    // The focused element, through shadow roots and same-origin frames.
    let a: Element | null = document.activeElement;
    for (let i = 0; a && i < 12; i++) {
      let inner: Element | null | undefined = (a as HTMLElement).shadowRoot?.activeElement;
      if (!inner && (a.tagName === 'IFRAME' || a.tagName === 'FRAME')) {
        try {
          inner = (a as HTMLIFrameElement).contentDocument?.activeElement;
        } catch {
          inner = null;
        }
      }
      if (!inner || inner === a) break;
      a = inner;
    }
    el = a;
  }
  if (!el) return '';
  const form: HTMLFormElement | null = (el as HTMLInputElement).form ?? el.closest('form');
  if (!form) return '';
  const btn = form.querySelector('button[type=submit], input[type=submit], input[type=image], button:not([type])') as HTMLElement | null;
  const name = btn ? btn.getAttribute('aria-label') || (btn as HTMLInputElement).value || btn.textContent || btn.getAttribute('alt') || '' : '';
  return [name, form.getAttribute('aria-label'), form.id, form.getAttribute('name'), form.getAttribute('action')]
    .map((x) => (x ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' · ')
    .slice(0, 200);
}

export function scrollInfo(): { x: number; y: number; w: number; h: number } {
  return { x: Math.round(window.innerWidth / 2), y: Math.round(window.innerHeight / 2), w: window.innerWidth, h: window.innerHeight };
}

/** Resolves once the DOM has had no mutations for `quietMs` (or after `maxMs`). */
/** Resolves after quietMs without DOM mutations (never before minMs, never after maxMs). */
export function waitForDomQuiet(quietMs: number, maxMs: number, minMs = 0): Promise<number> {
  return new Promise((resolve) => {
    const start = Date.now();
    const delay = () => Math.max(quietMs, start + minMs - Date.now());
    let timer = setTimeout(done, delay());
    // Our own highlight box (added before a click, removed ~1s later) is not page activity.
    const ours = (n: Node) => n instanceof Element && n.getAttribute('data-browser-pilot') === 'highlight';
    const obs = new MutationObserver((records) => {
      if (records.every((rec) => rec.type === 'childList' && [...rec.addedNodes, ...rec.removedNodes].every(ours))) return;
      clearTimeout(timer);
      timer = setTimeout(done, delay());
    });
    obs.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: false });
    const hard = setTimeout(done, maxMs);
    function done() {
      obs.disconnect();
      clearTimeout(timer);
      clearTimeout(hard);
      resolve(Date.now() - start);
    }
  });
}

/** Current value of an editable element (for verifying typing). */
export function readValue(ref: number): { value: string; type: string; editable: boolean } | null {
  const W = window as any;
  let el = W.__bp?.refs?.[ref - 1]?.deref() as HTMLElement | undefined;
  if (!el) return null;
  const isText = (n: Element | null): n is HTMLInputElement | HTMLTextAreaElement => !!n && (n.tagName === 'INPUT' || n.tagName === 'TEXTAREA');
  const isField = (n: Element | null): boolean => isText(n) || !!(n as HTMLElement | null)?.isContentEditable;
  // The field was re-rendered (React remount) or the ref is a wrapper: read the focused field instead.
  if (!el.isConnected || (!isField(el) && !el.querySelector('input,textarea,[contenteditable=true],[contenteditable=""]'))) {
    let a: Element | null = document.activeElement;
    for (let i = 0; i < 10 && a; i++) {
      if (a.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
      else if ((a.tagName === 'IFRAME' || a.tagName === 'FRAME') && (a as HTMLIFrameElement).contentDocument?.activeElement) a = (a as HTMLIFrameElement).contentDocument!.activeElement;
      else break;
    }
    if (a && isField(a)) el = a as HTMLElement;
  }
  if (isText(el)) {
    return { value: el.value, type: el.tagName === 'INPUT' ? (el as HTMLInputElement).type : 'textarea', editable: !el.readOnly && !el.disabled };
  }
  if (el.isContentEditable) return { value: el.innerText, type: 'contenteditable', editable: true };
  const inner = el.querySelector('input,textarea,[contenteditable=true],[contenteditable=""]') as HTMLElement | null;
  if (inner) {
    const v = isText(inner) ? inner.value : inner.innerText;
    return { value: v, type: 'nested', editable: true };
  }
  return { value: '', type: el.tagName.toLowerCase(), editable: false };
}

/** Sets an input's value directly (date/time/color/range inputs ignore typed text). */
export function setInputValue(ref: number, value: string): string {
  const W = window as any;
  const el = W.__bp?.refs?.[ref - 1]?.deref() as HTMLInputElement | undefined;
  if (!el || el.tagName !== 'INPUT') return '';
  // The native setter of the element's own realm, so frameworks' value trackers (React) see the change.
  const proto = (el.ownerDocument.defaultView as any)?.HTMLInputElement?.prototype ?? HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return el.value;
}

/** Whether the page's visible text (same-origin iframes included) contains `needle` (case-insensitive). */
export function hasText(needle: string): boolean {
  const parts: string[] = [document.body?.innerText ?? ''];
  const visit = (doc: Document, depth: number) => {
    if (depth > 3) return;
    doc.querySelectorAll('iframe,frame').forEach((f) => {
      let d: Document | null = null;
      try {
        d = (f as HTMLIFrameElement).contentDocument;
      } catch {
        d = null;
      }
      if (d?.body) {
        parts.push(d.body.innerText ?? '');
        visit(d, depth + 1);
      }
    });
  };
  visit(document, 0);
  const t = parts.join('\n').replace(/\s+/g, ' ').toLowerCase();
  return t.includes(needle.replace(/\s+/g, ' ').toLowerCase());
}

/** Readable text of the whole page (main/article preferred, same-origin iframes appended), for reading long content. */
export function pageText(offset: number, maxChars: number): { text: string; total: number } {
  const root = document.querySelector('main, article, [role=main]') as HTMLElement | null;
  const src = root && root.innerText.trim().length > 500 ? root : document.body;
  let full = (src?.innerText ?? '').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
  const visit = (doc: Document, depth: number) => {
    if (depth > 3) return;
    doc.querySelectorAll('iframe,frame').forEach((f) => {
      let d: Document | null = null;
      try {
        d = (f as HTMLIFrameElement).contentDocument;
      } catch {
        d = null;
      }
      if (d?.body) {
        const t = (d.body.innerText ?? '').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
        if (t) full += `\n[iframe]\n${t}`;
        visit(d, depth + 1);
      }
    });
  };
  visit(document, 0);
  return { text: full.slice(offset, offset + maxChars), total: full.length };
}

/** Puts a file (base64 bytes) into a file input, like choosing it in the file dialog. */
export function setFileInput(ref: number, name: string, type: string, base64: string): { ok: boolean; error?: string; count?: number; target?: ElementMeta } {
  const W = window as any;
  const el = W.__bp?.refs?.[ref - 1]?.deref() as HTMLElement | undefined;
  if (!el || !el.isConnected) return { ok: false, error: `ref ${ref} not found on the current page. Call get_page to get fresh refs.` };
  const isFile = (n: Element | null): n is HTMLInputElement => !!n && n.tagName === 'INPUT' && (n as HTMLInputElement).type === 'file';
  let input: HTMLInputElement | null = isFile(el) ? el : (el.querySelector('input[type=file]') as HTMLInputElement | null);
  if (!input && el.tagName === 'LABEL') {
    const c = (el as HTMLLabelElement).control;
    if (isFile(c)) input = c;
  }
  if (!input) {
    // A styled upload button usually has a hidden file input in the same form (or the only one on the page).
    const scope = el.closest('form') ?? el.ownerDocument;
    const candidates = Array.from(scope.querySelectorAll('input[type=file]')) as HTMLInputElement[];
    if (candidates.length === 1) input = candidates[0];
  }
  if (!input) return { ok: false, error: `[${ref}] is not a file input and no file input was found near it. Pick the file-input element.` };
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const file = new File([bytes], name, { type });
  const dt = new DataTransfer();
  if (input.multiple) for (const f of Array.from(input.files ?? [])) dt.items.add(f);
  dt.items.add(file);
  input.files = dt.files;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  // What the file went into, for replay: the input itself, not the styled button the model picked.
  const own: ElementMeta | undefined = W.__bp?.meta?.[ref - 1];
  let target: ElementMeta | undefined = own;
  if (input !== el) {
    const all = Array.from(input.ownerDocument.querySelectorAll('input[type=file]'));
    const testAttr = ['data-testid', 'data-test', 'data-cy', 'data-qa'].find((a) => input!.getAttribute(a));
    const hintAttr = testAttr ?? (input.id ? 'id' : input.name ? 'name' : undefined);
    target = {
      role: 'file-input',
      name: '',
      tag: 'input',
      inputType: 'file',
      ...(hintAttr ? { hint: input.getAttribute(hintAttr)!, hintAttr } : {}),
      nth: all.length > 1 ? all.indexOf(input) : undefined,
      ...(own?.frames ? { frames: own.frames } : {}),
    };
  }
  return { ok: true, count: input.files.length, target };
}
