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

import type { ElementMeta } from './injected';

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
  /** A person looking at the page cannot see it (tiny, transparent, clipped or off the document). */
  concealed?: true;
}

export type HiddenReason = 'tiny' | 'transparent' | 'clipped' | 'off-page';

/** A form control a person looking at the page cannot see, for the user's own notice (never filled, checked or clicked). */
export interface HiddenItem {
  /** The snapshot ref, when the control is among the listed elements. */
  ref?: number;
  role: string;
  name: string;
  label: string;
  /** Checkbox / radio value attribute only; never a typed value. */
  value?: string;
  reason: HiddenReason;
  /** Page coordinates (scroll and frame offsets included). */
  rect: { left: number; top: number; width: number; height: number };
  /** Hidden text near the control (a heading or sentence a person never sees). */
  nearText: string;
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
  /** True when a visible reCAPTCHA / hCaptcha / Turnstile iframe is on the page. */
  captcha?: boolean;
  /** ElementMeta array parallel to refs (1-based ref = index + 1), included when requested for replay. */
  meta?: ElementMeta[];
  /** Full detail only: h1–h6 in document order. */
  outline?: SnapshotHeading[];
  /** Full detail only: each table's size and header cells. */
  tables?: SnapshotTable[];
  /** Full detail only: each form's action, method and hidden inputs. */
  forms?: SnapshotForm[];
  /** Concealed form controls, for the user's panel; absent when there are none. */
  hiddenItems?: HiddenItem[];
  /** Concealed controls beyond the listed ones. */
  moreHiddenItems?: number;
}

export interface SnapshotHeading {
  level: number;
  text: string;
}

export interface SnapshotTable {
  rows: number;
  cols: number;
  headers: string[];
  caption?: string;
}

export interface SnapshotForm {
  action: string;
  method: string;
  /** Up to a page's worth of hidden inputs; values are masked on the extension side unless the site is opened up. */
  hidden: { name: string; value: string }[];
  /** Hidden inputs beyond the listed ones. */
  moreHidden?: number;
}

export function domSnapshot(opts: { maxElements: number; maxOffscreen: number; maxText: number; includeMeta?: boolean; extras?: boolean }): PageSnapshot {
  const W = window as any;
  const refs: WeakRef<Element>[] = [];
  const meta: ElementMeta[] = [];
  const secretEls: WeakSet<Element> | undefined = W.__bpSecretEls;
  W.__bp = { refs, meta };
  // A password field a page switched to text ("show password") stays hidden: remembered once seen as a
  // password, or known by its autocomplete, name or id. Defined here: this function runs in the page.
  const wasPassword: WeakSet<Element> = W.__bpWasPassword ?? (W.__bpWasPassword = new WeakSet<Element>());
  // PASSWORD_NAME: the same in every injected copy (tests/unit/password-name.test.ts compares them).
  const PASSWORD_WORD = /password|passwd|passcode|passphrase|secret/i;
  const PASSWORD_TOKEN = /^(?:pass|pin|otp)\d*$|pwd?\d*$/;
  // Split at separators and camelCase humps: userPwd, user_pw, loginPw1; not passport or bypass.
  const passwordName = (name = '') => PASSWORD_WORD.test(name) || name.replace(/([a-z\d])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z\d]+/).some((t) => PASSWORD_TOKEN.test(t));
  // PASSWORD_NAME end
  // CONCEALED: the same in every injected copy (tests/unit/concealed-copies.test.ts compares them).
  // What a person looking at the page cannot see: tiny, transparent, clipped or parked off the document.
  const CONCEAL_MIN_BOX = 3;
  const CONCEAL_MIN_OPACITY = 0.05;
  const CONCEAL_MIN_FONT = 4;
  const CONCEAL_CONTROL = 'input:not([type=hidden]),select,textarea,[contenteditable=""],[contenteditable=true],[role=checkbox],[role=radio],[role=switch],[role=textbox],[role=searchbox],[role=combobox],[role=slider]';
  const concealWin = (el: Element) => el.ownerDocument.defaultView ?? window;
  const tinyBox = (r: DOMRect) => r.width < CONCEAL_MIN_BOX || r.height < CONCEAL_MIN_BOX;
  const clippedAway = (st: CSSStyleDeclaration): boolean => {
    const rect = /^rect\(\s*(-?[\d.]+)(?:px)?[\s,]+(-?[\d.]+)(?:px)?[\s,]+(-?[\d.]+)(?:px)?[\s,]+(-?[\d.]+)(?:px)?\s*\)$/.exec(st.clip ?? '');
    if (rect && (Number(rect[2]) - Number(rect[4]) < CONCEAL_MIN_BOX || Number(rect[3]) - Number(rect[1]) < CONCEAL_MIN_BOX)) return true;
    return /^inset\(\s*(?:50|100)%/.test(st.clipPath ?? '');
  };
  const boxHidden = (el: Element, ownOpacity = true): boolean => {
    const win = concealWin(el);
    if (tinyBox(el.getBoundingClientRect())) return true;
    for (let n: Element | null = el; n; n = n.parentElement) {
      const st = win.getComputedStyle(n);
      // Only its own opacity: a faded ancestor is usually a scroll-reveal animation, shown once the page reaches it.
      if (ownOpacity && n === el && st.opacity !== '' && Number(st.opacity) < CONCEAL_MIN_OPACITY) return true;
      if (clippedAway(st)) return true;
    }
    return false;
  };
  // Inside a box folded to nothing. Counted for form controls only: closed tab panels and accordions fold their links away too.
  const collapsedAway = (el: Element): boolean => {
    const win = concealWin(el);
    for (let n = el.parentElement; n; n = n.parentElement) {
      const st = win.getComputedStyle(n);
      const clips = [st.overflow, st.overflowX, st.overflowY].some((v) => !!v && v !== 'visible');
      if (clips && tinyBox(n.getBoundingClientRect())) return true;
    }
    return false;
  };
  // Parked where no scrolling reaches (left:-9999px). Counted for form controls only: a carousel keeps its other slides there.
  const offDocument = (el: Element): boolean => {
    const win = concealWin(el);
    const r = el.getBoundingClientRect();
    // Measured inside the nearest box that scrolls: a sidebar scrolled past its search field still reaches it.
    for (let n = el.parentElement; n; n = n.parentElement) {
      const st = win.getComputedStyle(n);
      if (![st.overflowX, st.overflowY].some((v) => v === 'auto' || v === 'scroll' || v === 'hidden')) continue;
      if (n.scrollHeight <= n.clientHeight + 1 && n.scrollWidth <= n.clientWidth + 1) continue;
      const q = n.getBoundingClientRect();
      return r.right - q.left + n.scrollLeft <= 0 || r.bottom - q.top + n.scrollTop <= 0;
    }
    return r.right + win.scrollX <= 0 || r.bottom + win.scrollY <= 0;
  };
  const textHidden = (el: Element): boolean => {
    const st = concealWin(el).getComputedStyle(el);
    const color = (st.color ?? '').trim().toLowerCase();
    if (color === 'transparent') return true;
    const parts = /^rgba?\(([^)]*)\)$/.exec(color)?.[1].split(/[\s,/]+/).filter(Boolean) ?? [];
    if (parts.length === 4) {
      const alpha = parts[3].endsWith('%') ? parseFloat(parts[3]) / 100 : parseFloat(parts[3]);
      if (alpha < CONCEAL_MIN_OPACITY) return true;
    }
    const size = parseFloat(st.fontSize);
    return !Number.isNaN(size) && size < CONCEAL_MIN_FONT;
  };
  // A label without text still shows when it has a box: a photo to pick, a drawn switch.
  const labelShown = (label: Element | null): boolean => !!label && !boxHidden(label) && !offDocument(label) && !collapsedAway(label) && (!(label.textContent ?? '').trim() || !textHidden(label));
  const hasShownLabel = (el: Element): boolean => {
    const labels = Array.from((el as HTMLInputElement).labels ?? []);
    const wrapping = el.closest('label');
    if (wrapping) labels.push(wrapping);
    for (const id of (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean)) {
      const target = el.ownerDocument.getElementById(id);
      if (target) labels.push(target as HTMLLabelElement);
    }
    return labels.some(labelShown);
  };
  // A transparent control laid over what the person does see (a drawn switch, an upload button) is that thing's click target.
  const coversVisual = (el: Element): boolean => {
    const p = el.parentElement;
    if (!p) return false;
    if (Array.from(p.childNodes).some((n) => n.nodeType === 3 && !!(n.nodeValue ?? '').trim()) && !boxHidden(p) && !textHidden(p)) return true;
    const r = el.getBoundingClientRect();
    const over = (o: Element): boolean => {
      const q = o.getBoundingClientRect();
      return q.left < r.right && q.right > r.left && q.top < r.bottom && q.bottom > r.top;
    };
    return Array.from(p.children).some((c) => c !== el && !c.matches(CONCEAL_CONTROL) && over(c) && !boxHidden(c));
  };
  const concealed = (el: Element): boolean => {
    if (el.tagName === 'LABEL') return boxHidden(el) || textHidden(el);
    if (!el.matches(CONCEAL_CONTROL)) return boxHidden(el);
    if (hasShownLabel(el)) return false;
    if (boxHidden(el, false) || offDocument(el) || collapsedAway(el)) return true;
    return boxHidden(el) && !coversVisual(el);
  };
  // CONCEALED end
  const passwordLike = (input: HTMLInputElement): boolean => {
    if (input.type === 'password') {
      wasPassword.add(input);
      return true;
    }
    if (wasPassword.has(input)) return true;
    if (/password|one-time-code/i.test(input.getAttribute('autocomplete') ?? '')) return true;
    return passwordName(input.name) || passwordName(input.id);
  };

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
  // Full detail: the attributes a tester or a test script would address the element by, on every line.
  /** A hint value: whitespace collapsed, in quotes when it has spaces so it reads (and is masked) as one value. */
  const quote = (v: string): string => {
    const one = v.replace(/\s+/g, ' ').trim();
    return one.includes(' ') ? `"${one.replace(/"/g, "'")}"` : one;
  };
  const attrHint = (el: Element): string | undefined => {
    const parts: string[] = [];
    for (const a of ['id', 'name']) {
      const v = el.getAttribute(a);
      if (v && v.length <= 60) parts.push(`${a}=${quote(v)}`);
    }
    let data = 0;
    for (const at of Array.from(el.attributes)) {
      if (!at.name.startsWith('data-') || !at.value || at.value.length > 40 || data >= 4) continue;
      parts.push(`${at.name}=${quote(at.value)}`);
      data++;
    }
    return parts.length ? parts.join(' ') : undefined;
  };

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
    // A framework can echo the current value into aria-label or data-* on the same element.
    const personal = !!W.__bpPersonalEls?.has(el);
    const entry: SnapshotElement = { ref, role, name: personal ? '••••' : nameOf(el), inView, ...(concealed(el) ? { concealed: true as const } : {}) };
    const tag = el.tagName.toLowerCase();
    const hp = personal ? undefined : hintPair(el);
    const path = framePath(el);
    meta.push({ role, name: entry.name, tag, ...(entry.concealed ? { concealed: true as const } : {}), hint: hp?.value, hintAttr: hp?.attr, inputType: tag === 'input' ? (el as HTMLInputElement).type.toLowerCase() : undefined, ...(path.length ? { frames: path } : {}) });
    if (tag === 'input' || tag === 'textarea') {
      const input = el as HTMLInputElement;
      const t = (input.type || 'text').toLowerCase();
      if (tag === 'input' && !['text', 'search', 'checkbox', 'radio', 'button', 'submit', 'reset', 'image'].includes(t)) entry.inputType = t;
      if (input.type === 'checkbox' || input.type === 'radio') entry.checked = input.checked;
      else if (!['button', 'submit', 'reset', 'image', 'file'].includes(input.type)) {
        const isSecretEl = (tag === 'input' && passwordLike(input)) || !!secretEls?.has(el) || personal;
        entry.value = isSecretEl ? (input.value ? '••••' : '') : clean(input.value, 60);
      }
    } else if (tag === 'select') {
      const sel = el as HTMLSelectElement;
      entry.value = clean(sel.selectedOptions[0]?.text ?? '', 60);
      entry.options = Array.from(sel.options).slice(0, 15).map((o) => clean(o.text, 40));
    } else if ((el as HTMLElement).isContentEditable) {
      const raw = (el as HTMLElement).innerText;
      entry.value = secretEls?.has(el) ? (raw ? '••••' : '') : clean(raw, 60);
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
    const attrs = opts.extras && !personal ? attrHint(el) : undefined;
    if (attrs) entry.hint = attrs;
    else if (!entry.name || entry.name.length <= 2 || /^\d+$/.test(entry.name)) {
      const h = hintOf(el);
      if (h) entry.hint = h;
    }
    if (el === active) focused = ref;
    elements.push(entry);
  }
  // Which of several same-looking elements an action hit ("Add to cart" ×6), for the exported locator.
  // A unique element gets no position, so its exported locator stays plain (no .nth(0)).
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
  const HIDDEN_TEXT_MARK = '[hidden from people] ';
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
    let lastHidden = false;
    let markedBlock: Element | null = null;
    for (let n = tw.nextNode(); n; n = tw.nextNode()) {
      const p = n.parentElement!;
      const r = p.getBoundingClientRect();
      if (r.bottom + f.dy < top || r.top + f.dy > bottom || r.width < 1 || r.height < 1) continue;
      if (p !== lastParent && !isVisible(p)) continue;
      const t = n.nodeValue!.replace(/\s+/g, ' ').trim();
      if (!t) continue;
      const blk = blockOf(p);
      const block = blk !== lastBlock;
      if (p !== lastParent) lastHidden = boxHidden(p) || textHidden(p);
      const mark = lastHidden && markedBlock !== blk ? HIDDEN_TEXT_MARK : '';
      if (mark) markedBlock = blk;
      lastBlock = blk;
      lastParent = p;
      if (total + t.length > budget) {
        truncated = true;
        break;
      }
      chunks.push((block && chunks.length ? '\n' : ' ') + mark + t);
      total += t.length + mark.length + 1;
    }
    return chunks.join('').replace(/^ /, '').replace(/ *\n */g, '\n').replace(/\n{2,}/g, '\n');
  };
  const body = document.body ?? document.documentElement;
  const mainEl = opts.maxText > 0 ? (document.querySelector('main, [role=main], article, #content, #main') as HTMLElement | null) : null;
  let viewText = '';
  if (opts.maxText > 0) {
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
  }
  const CAPTCHA_RE = /(?:google\.com\/recaptcha|recaptcha\.net\/recaptcha|hcaptcha\.com|challenges\.cloudflare\.com\/turnstile)/i;
  let captcha = false;
  for (const doc of [document, ...frameDocs]) {
    for (const f of Array.from(doc.querySelectorAll('iframe'))) {
      const src = f.getAttribute('src') ?? '';
      if (CAPTCHA_RE.test(src) && isVisible(f)) {
        captcha = true;
        break;
      }
    }
    if (captcha) break;
  }
  // Full detail: the page's structure, read from the top document and its same-origin frames.
  const docs = [document, ...frameDocs];
  const all = (sel: string) => docs.flatMap((d) => Array.from(d.querySelectorAll(sel)));
  const shown = (el: Element) => {
    const st = styleOf(el);
    return st.display !== 'none' && st.visibility !== 'hidden';
  };
  const extras = opts.extras
    ? {
        outline: all('h1,h2,h3,h4,h5,h6')
          .filter((h) => shown(h) && clean((h as HTMLElement).innerText || h.textContent, 80))
          .slice(0, 80)
          .map((h) => ({ level: Number(h.tagName[1]), text: clean((h as HTMLElement).innerText || h.textContent, 80) })),
        tables: (all('table') as HTMLTableElement[])
          .filter((tb) => shown(tb) && tb.rows.length > 0)
          .slice(0, 25)
          .map((tb) => {
            const cols = Array.from(tb.rows).reduce((most, r) => Math.max(most, Array.from(r.cells).reduce((n, c) => n + (c.colSpan || 1), 0)), 0);
            const head = tb.tHead?.rows[0] ?? Array.from(tb.rows).find((r) => r.cells.length && Array.from(r.cells).every((c) => c.tagName === 'TH'));
            const caption = clean(tb.caption?.innerText, 60);
            return { rows: tb.rows.length, cols, headers: head ? Array.from(head.cells).slice(0, 15).map((c) => clean(c.innerText || c.textContent, 30)) : [], ...(caption ? { caption } : {}) };
          }),
        forms: (all('form') as HTMLFormElement[]).slice(0, 15).map((f) => {
          const raw = f.getAttribute('action');
          let action = '';
          try {
            action = raw ? new URL(raw, f.ownerDocument.baseURI).href : '';
          } catch {
            action = raw ?? '';
          }
          const hiddenEls = Array.from(f.querySelectorAll('input[type=hidden]')) as HTMLInputElement[];
          const hidden = hiddenEls.slice(0, 20).map((h) => ({ name: h.name || h.id || '(unnamed)', value: W.__bpPersonalEls?.has(h) ? '••••' : h.value.slice(0, 4000) }));
          return { action, method: (f.getAttribute('method') || 'GET').toUpperCase(), hidden, ...(hiddenEls.length > hidden.length ? { moreHidden: hiddenEls.length - hidden.length } : {}) };
        }),
      }
    : {};
  // Hidden form controls for the user's notice. A control that is not displayed at all (display:none) is no trap.
  const MAX_HIDDEN_ITEMS = 20;
  const MAX_NEAR_LEVELS = 3;
  const HIDDEN_OWN_TEXT = 'label,select,textarea,option,script,style,noscript,template';
  const rendered = (el: Element): boolean => {
    const win = concealWin(el);
    if (win.getComputedStyle(el).visibility === 'hidden') return false;
    for (let n: Element | null = el; n; n = n.parentElement) if (n.hasAttribute('hidden') || win.getComputedStyle(n).display === 'none') return false;
    return true;
  };
  const hiddenReason = (el: Element): HiddenReason => {
    if (tinyBox(el.getBoundingClientRect())) return 'tiny';
    const opacity = concealWin(el).getComputedStyle(el).opacity;
    if (opacity !== '' && Number(opacity) < CONCEAL_MIN_OPACITY) return 'transparent';
    return boxHidden(el) || collapsedAway(el) ? 'clipped' : 'off-page';
  };
  // A control only folded away with its panel (a closed accordion) is refused like the rest but is no news for the user.
  const foldedOnly = (el: Element): boolean => collapsedAway(el) && !boxHidden(el) && !offDocument(el);
  // An off-canvas menu parks its whole panel, links and all, off the page until it is opened.
  const parkedPanel = (el: Element): boolean => {
    if (!offDocument(el) || boxHidden(el)) return false;
    let panel: Element = el;
    for (let n = el.parentElement; n && offDocument(n); n = n.parentElement) panel = n;
    return panel !== el && !!panel.querySelector('a[href],button');
  };
  const nearHidden = new Map<Element, string>();
  const hiddenTextNear = (el: Element): string => {
    let box: Element = el;
    for (let i = 0; i < MAX_NEAR_LEVELS && box.parentElement && box.parentElement !== el.ownerDocument.body; i++) box = box.parentElement;
    const cached = nearHidden.get(box);
    if (cached !== undefined) return cached;
    const parts: string[] = [];
    const tw = box.ownerDocument.createTreeWalker(box, NodeFilter.SHOW_TEXT);
    for (let n = tw.nextNode(); n && parts.length < 40; n = tw.nextNode()) {
      const p = n.parentElement;
      const text = clean(n.nodeValue, 200);
      if (p && text && !p.closest(HIDDEN_OWN_TEXT) && (boxHidden(p) || textHidden(p))) parts.push(text);
    }
    const near = clean(parts.join(' '), 200);
    nearHidden.set(box, near);
    return near;
  };
  const hiddenLabel = (el: Element): string => {
    const labels = new Set<Element>(Array.from((el as HTMLInputElement).labels ?? []));
    const wrapping = el.closest('label');
    if (wrapping) labels.add(wrapping);
    return clean(Array.from(labels).map((l) => l.textContent).join(' ') || el.getAttribute('aria-label'), 80);
  };
  const hiddenItemOf = (el: Element): HiddenItem => {
    const r = rectOf(el);
    const type = el.tagName === 'INPUT' ? (el as HTMLInputElement).type : '';
    const value = (type === 'checkbox' || type === 'radio') && el.hasAttribute('value') ? clean(el.getAttribute('value'), 40) : '';
    const ref = refs.findIndex((w) => w.deref() === el) + 1;
    return {
      ...(ref ? { ref } : {}),
      role: roleOf(el),
      name: clean(el.getAttribute('name') || el.id, 40),
      label: hiddenLabel(el),
      ...(value ? { value } : {}),
      reason: hiddenReason(el),
      rect: { left: Math.round(r.left + window.scrollX), top: Math.round(r.top + window.scrollY), width: Math.round(r.width), height: Math.round(r.height) },
      nearText: hiddenTextNear(el),
    };
  };
  const hiddenControls = found.filter((el) => el.matches(CONCEAL_CONTROL) && rendered(el) && concealed(el) && !foldedOnly(el) && !parkedPanel(el));
  const hiddenItems = hiddenControls.slice(0, MAX_HIDDEN_ITEMS).map(hiddenItemOf);
  return {
    ...extras,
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
    ...(captcha ? { captcha: true } : {}),
    ...(hiddenItems.length ? { hiddenItems, ...(hiddenControls.length > hiddenItems.length ? { moreHiddenItems: hiddenControls.length - hiddenItems.length } : {}) } : {}),
    ...(opts.includeMeta ? { meta } : {}),
  };
}
