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

export interface SnapshotElement {
  ref: number;
  role: string;
  name: string;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  expanded?: boolean;
  href?: string;
  options?: string[];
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

export function domSnapshot(opts: { maxElements: number; maxText: number }): PageSnapshot {
  const W = window as any;
  const refs: WeakRef<Element>[] = [];
  W.__bp = { refs };

  const SELECTOR = [
    'a[href]', 'button', 'input:not([type=hidden])', 'select', 'textarea', 'summary', 'label[for]',
    '[role=button]', '[role=link]', '[role=checkbox]', '[role=radio]', '[role=tab]', '[role=menuitem]',
    '[role=menuitemcheckbox]', '[role=option]', '[role=switch]', '[role=combobox]', '[role=textbox]',
    '[role=searchbox]', '[role=slider]', '[role=treeitem]', '[contenteditable=""]', '[contenteditable=true]',
    '[onclick]', '[tabindex]:not([tabindex="-1"])',
  ].join(',');

  const clean = (s: string | null | undefined, max = 80) => {
    const t = (s ?? '').replace(/\s+/g, ' ').trim();
    return t.length > max ? t.slice(0, max - 1) + '…' : t;
  };

  const isVisible = (el: Element) => {
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return false;
    const st = getComputedStyle(el);
    if (st.visibility === 'hidden' || st.display === 'none' || Number(st.opacity) === 0) return false;
    return true;
  };

  const textOf = (id: string) => {
    const el = document.getElementById(id);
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
      const t = by.split(/\s+/).map(textOf).join(' ');
      if (clean(t)) return clean(t);
    }
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      const input = el as HTMLInputElement;
      const labels = input.labels ? Array.from(input.labels).map((l) => l.innerText).join(' ') : '';
      if (clean(labels)) return clean(labels);
      if (['button', 'submit', 'reset'].includes(input.type) && input.value) return clean(input.value);
      const ph = input.getAttribute('placeholder') || input.getAttribute('title') || input.getAttribute('name') || input.getAttribute('alt');
      if (ph) return clean(ph);
    }
    const inner = clean((el as HTMLElement).innerText);
    if (inner) return inner;
    const t = el.getAttribute('title') || el.getAttribute('alt');
    if (t) return clean(t);
    const img = el.querySelector('img[alt], svg[aria-label], [title]');
    if (img) return clean(img.getAttribute('alt') || img.getAttribute('aria-label') || img.getAttribute('title'));
    return '';
  };

  // Collect candidates in document order, descending into open shadow roots.
  const found: Element[] = [];
  const walk = (root: Document | ShadowRoot | Element) => {
    root.querySelectorAll('*').forEach((el) => {
      if (el.matches(SELECTOR)) found.push(el);
      if ((el as HTMLElement).shadowRoot) walk((el as HTMLElement).shadowRoot!);
    });
  };
  walk(document);

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const seen = new Set<Element>();
  const items: { el: Element; inView: boolean }[] = [];
  for (const el of found) {
    if (seen.has(el)) continue;
    if (!isVisible(el)) continue;
    // Skip elements nested in a link/button that is already listed — they act as one control.
    const parentControl = el.parentElement?.closest('a[href],button,[role=button],[role=link]');
    if (parentControl && seen.has(parentControl) && !el.matches('input,select,textarea')) continue;
    // Skip label[for] whose control is itself listed.
    if (el.tagName === 'LABEL') {
      const ctl = (el as HTMLLabelElement).control;
      if (ctl && isVisible(ctl)) continue;
    }
    seen.add(el);
    const r = el.getBoundingClientRect();
    const inView = r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw;
    items.push({ el, inView });
  }

  // Keep everything in the viewport, then fill with off-screen elements.
  const inViewItems = items.filter((i) => i.inView);
  const offItems = items.filter((i) => !i.inView);
  const budget = Math.max(0, opts.maxElements - inViewItems.length);
  const keep = new Set([...inViewItems.slice(0, opts.maxElements), ...offItems.slice(0, budget)].map((i) => i.el));
  const omitted = items.length - keep.size;

  const elements: SnapshotElement[] = [];
  let focused: number | undefined;
  for (const { el, inView } of items) {
    if (!keep.has(el)) continue;
    refs.push(new WeakRef(el));
    const ref = refs.length;
    const role = roleOf(el);
    const entry: SnapshotElement = { ref, role, name: nameOf(el), inView };
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea') {
      const input = el as HTMLInputElement;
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
      if (href && !href.startsWith('javascript:')) entry.href = clean(href, 60);
    }
    if (el === document.activeElement) focused = ref;
    elements.push(entry);
  }

  const fullText = (document.body?.innerText || '').replace(/\n{3,}/g, '\n\n').trim();
  return {
    url: location.href,
    title: document.title,
    scrollY: Math.round(window.scrollY),
    scrollHeight: Math.round(document.documentElement.scrollHeight),
    viewportHeight: vh,
    viewportWidth: vw,
    elements,
    omitted,
    text: fullText.slice(0, opts.maxText),
    textTruncated: fullText.length > opts.maxText,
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
}

/** Scrolls the referenced element into view and returns its center point. */
export function locateRef(ref: number, highlight: boolean): ElementPoint {
  const W = window as any;
  const el: Element | undefined = W.__bp?.refs?.[ref - 1]?.deref();
  if (!el || !el.isConnected) {
    return { ok: false, error: `ref ${ref} not found on the current page. Call get_page to get fresh refs.` };
  }
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as ScrollBehavior });
  const r = el.getBoundingClientRect();
  const x = Math.round(r.left + r.width / 2);
  const y = Math.round(r.top + Math.min(r.height / 2, 20));
  let covered: string | undefined;
  const top = document.elementFromPoint(x, y);
  if (top && top !== el && !el.contains(top) && !top.contains(el)) {
    covered = `${top.tagName.toLowerCase()}${top.id ? '#' + top.id : ''}`;
  }
  if (highlight) {
    const box = document.createElement('div');
    box.setAttribute('data-browser-pilot', 'highlight');
    Object.assign(box.style, {
      position: 'fixed', left: r.left - 3 + 'px', top: r.top - 3 + 'px', width: r.width + 6 + 'px',
      height: r.height + 6 + 'px', border: '2px solid #ff5a1f', borderRadius: '4px', background: 'rgba(255,90,31,0.12)',
      zIndex: '2147483647', pointerEvents: 'none', transition: 'opacity .4s',
    });
    document.documentElement.appendChild(box);
    setTimeout(() => (box.style.opacity = '0'), 700);
    setTimeout(() => box.remove(), 1200);
  }
  return { ok: true, x, y, tag: el.tagName.toLowerCase(), covered };
}

/** Selects the existing content of an editable element so typing replaces it. */
export function selectContents(ref: number): boolean {
  const W = window as any;
  const el = W.__bp?.refs?.[ref - 1]?.deref() as HTMLElement | undefined;
  if (!el) return false;
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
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
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    return true;
  }
  return false;
}

export function selectOption(ref: number, option: string): { ok: boolean; error?: string; selected?: string } {
  const W = window as any;
  const el = W.__bp?.refs?.[ref - 1]?.deref();
  if (!(el instanceof HTMLSelectElement)) return { ok: false, error: `ref ${ref} is not a <select>. Click it instead.` };
  const wanted = option.trim().toLowerCase();
  const opt =
    Array.from(el.options).find((o) => o.value.toLowerCase() === wanted || o.text.trim().toLowerCase() === wanted) ||
    Array.from(el.options).find((o) => o.text.toLowerCase().includes(wanted));
  if (!opt) return { ok: false, error: `No option matching "${option}". Options: ${Array.from(el.options).map((o) => o.text.trim()).join(', ')}` };
  el.value = opt.value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true, selected: opt.text.trim() };
}

export function scrollInfo(): { x: number; y: number; w: number; h: number } {
  return { x: Math.round(window.innerWidth / 2), y: Math.round(window.innerHeight / 2), w: window.innerWidth, h: window.innerHeight };
}
