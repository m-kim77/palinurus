/**
 * Functions injected into the page for the pixel check (see visible-pixels.ts). Serialized with
 * Function.toString(): self-contained, no imports. Elements come from the refs kept in window.__bp.
 */

/** What hidePixelSet hides: the control with its labels and drawings, only the drawings, or the control with its drawings and its frame. */
export type PixelScope = 'set' | 'drawn' | 'frame';

export interface PixelPrepared {
  /** False: this target is not checked (a button or link). */
  applies: boolean;
  /** The region to capture, in CSS px of the top page (the clip of a capture); absent when there is nothing on screen to look at. */
  region?: { x: number; y: number; width: number; height: number };
  /** 'probe': a text field, asked "would a person see what is typed here?"; 'hide': everything else, asked "does hiding it change the screen?". */
  mode?: 'probe' | 'hide';
  /** A field frame drawn around the control by an ancestor can stand in when the first answer is hidden (the region covers it). */
  frame?: boolean;
  /** Something drawn under the control (a highlighted copy of what is typed, a drawn switch) can stand in when the first answer is hidden. */
  drawn?: boolean;
  /** A password field: what a person sees of typing there is small round dots. */
  dots?: boolean;
  /** Our marker, shown with every change: its size in CSS px, at the region's top left. Its pixels must show up in the picture of the changed state. */
  canary?: number;
}

/**
 * Works out what a person would see of [ref]: the element, its labels, and what is drawn for it (a
 * label's control; transparent controls' drawn siblings). Keeps that set for hidePixelSet and hides
 * the locate highlight. `onlyControls`: act only for form controls and labels (a click).
 * `scroll`: bring it into view first (type, select and fill do not scroll by themselves).
 */
export function preparePixelCheck(ref: number, onlyControls: boolean, scroll: boolean): PixelPrepared {
  const W = window as any;
  // A check that was cut short leaves nothing behind.
  W.__bpPixel?.restoreAll?.();
  delete W.__bpPixel;
  const el: Element | undefined = W.__bp?.refs?.[ref - 1]?.deref();
  if (!el || !el.isConnected) return { applies: false };
  const CONTROL = 'input:not([type=hidden]),select,textarea,[contenteditable=""],[contenteditable=true],[role=checkbox],[role=radio],[role=switch],[role=textbox],[role=searchbox],[role=combobox],[role=slider]';
  const isButtonInput = el.tagName === 'INPUT' && /^(submit|button|reset|image)$/i.test((el as HTMLInputElement).type);
  if (onlyControls && (isButtonInput || (el.tagName !== 'LABEL' && !el.matches(CONTROL)))) return { applies: false };
  if (scroll) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as ScrollBehavior });

  const set = new Set<Element>([el]);
  const drawn: Element[] = [];
  if (el.tagName === 'LABEL') {
    const control = (el as HTMLLabelElement).control;
    if (control) set.add(control);
  } else {
    for (const l of Array.from((el as HTMLInputElement).labels ?? [])) set.add(l);
    const wrapping = el.closest('label');
    if (wrapping) set.add(wrapping);
    for (const id of (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean)) {
      const target = el.ownerDocument.getElementById(id);
      if (target) set.add(target);
    }
    // A transparent control laid over a drawn switch or box: the drawing is what the person sees.
    // Only when the control is on top or see-through: an opaque control that a sibling lies over is hidden by it, and the sibling is not what the person sees of it.
    const parent = el.parentElement;
    const r = el.getBoundingClientRect();
    const topAt = el.ownerDocument.elementFromPoint?.(r.left + r.width / 2, r.top + r.height / 2) ?? null;
    const seeThrough = Number(el.ownerDocument.defaultView?.getComputedStyle(el).opacity) < 0.5;
    if (parent && (seeThrough || !topAt || topAt === el || el.contains(topAt))) {
      for (const c of Array.from(parent.children)) {
        if (c === el || c.matches(CONTROL)) continue;
        const q = c.getBoundingClientRect();
        if (q.width > 0 && q.height > 0 && q.left < r.right && q.right > r.left && q.top < r.bottom && q.bottom > r.top) {
          set.add(c);
          drawn.push(c);
        }
      }
    }
  }

  // Where each one is in the top viewport (same-origin iframes add their own offset).
  const topRect = (e: Element): DOMRect | null => {
    let dx = 0;
    let dy = 0;
    for (let doc = e.ownerDocument; doc !== document; ) {
      const fe = doc.defaultView?.frameElement as HTMLElement | null;
      if (!fe) return null;
      const fr = fe.getBoundingClientRect();
      dx += fr.left + fe.clientLeft;
      dy += fr.top + fe.clientTop;
      doc = fe.ownerDocument;
    }
    const b = e.getBoundingClientRect();
    return new DOMRect(b.left + dx, b.top + dy, b.width, b.height);
  };
  // Inside a frame of another site its rectangles cannot be placed on the screen: nothing to look at.
  if (window.top !== window) {
    try {
      void window.top?.document;
    } catch {
      return { applies: true };
    }
  }
  const PAD = 4;
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  const grow = (b: DOMRect) => {
    left = Math.min(left, b.left);
    top = Math.min(top, b.top);
    right = Math.max(right, b.right);
    bottom = Math.max(bottom, b.bottom);
  };
  for (const e of set) {
    const b = topRect(e);
    if (b && (b.width > 0 || b.height > 0)) grow(b);
  }
  const unionArea = Number.isFinite(left) ? (right - left) * (bottom - top) : 0;

  // The frame a field is drawn in by an ancestor (antd's selector, a search box's wrapper): the largest of the
  // nearest ancestors that holds this control and nothing else to fill, within a small multiple of its own size.
  const FRAME_LEVELS = 3;
  const FRAME_AREA_FACTOR = 4;
  const FRAME_AREA_FLOOR = 12000;
  let frameEl: Element | null = null;
  if (el.parentElement && Number.isFinite(left)) {
    const own = (c: Element) => Array.from(set).some((s) => s === c || s.contains(c));
    const er = topRect(el);
    let n: Element | null = el.parentElement;
    for (let level = 0; n && level < FRAME_LEVELS && n !== document.body && n !== document.documentElement; level++, n = n.parentElement) {
      const nr = topRect(n);
      if (!nr || !er) break;
      const holds = nr.left <= er.left + 1 && nr.top <= er.top + 1 && nr.right >= er.right - 1 && nr.bottom >= er.bottom - 1;
      const fits = nr.width * nr.height <= Math.max(unionArea * FRAME_AREA_FACTOR, FRAME_AREA_FLOOR);
      const alone = Array.from(n.querySelectorAll(CONTROL)).every(own);
      if (!holds || !fits || !alone) break;
      frameEl = n;
    }
    if (frameEl) {
      const fr = topRect(frameEl);
      if (fr) grow(fr);
    }
  }

  const hideStyle: [string, string][] = [['visibility', 'hidden'], ['transition', 'none']];
  type Saved = { el: HTMLElement; style: string | null };
  const putBack = (list: Saved[]) => {
    for (const h of list.splice(0)) {
      if (h.style == null) {
        // Reading it first makes Chrome write the pending inline style out; removing it straight after setProperty leaves style="".
        void h.el.getAttribute('style');
        h.el.removeAttribute('style');
      } else h.el.setAttribute('style', h.style);
    }
  };
  const hideInto = (list: Saved[], e: Element) => {
    const h = e as HTMLElement;
    if (!h.style || list.some((x) => x.el === h)) return;
    list.push({ el: h, style: h.getAttribute('style') });
    for (const [k, v] of hideStyle) h.style.setProperty(k, v, 'important');
  };

  // Text fields are asked a different question: would a person see what is typed here? An empty field drawn by its wrapper shows nothing when hidden.
  const input = el as HTMLInputElement;
  const TEXT_TYPE = /^(|text|search|email|tel|url|password|number)$/i;
  const textField = el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && TEXT_TYPE.test(input.getAttribute('type') ?? 'text'));
  const mode: 'probe' | 'hide' = textField ? 'probe' : 'hide';
  // A frame drawn by an ancestor (antd's selector) can stand in for the probe: a white field in a white frame shows nothing either way.
  const useFrame = !!frameEl;

  const CANARY_PX = 6;
  const x0 = Math.max(0, Math.floor(left - PAD));
  const y0 = Math.max(0, Math.floor(top - PAD));
  const x1 = Math.min(window.innerWidth, Math.ceil(right + PAD));
  const y1 = Math.min(window.innerHeight, Math.ceil(bottom + PAD));
  const shown: Saved[] = [];
  const marks: Saved[] = [];
  const state = {
    set: Array.from(set),
    frame: useFrame ? frameEl : null,
    shown,
    marks,
    /** Resolves after the page has painted twice (or soon, where there is no animation frame). */
    paint(): Promise<boolean> | boolean {
      void document.documentElement.offsetWidth;
      if (typeof requestAnimationFrame !== 'function') return true;
      return new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(true), 80);
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            clearTimeout(timer);
            resolve(true);
          }),
        );
      });
    },
    /** Where the control and the viewport were when this was worked out: a layout that has moved since (a debugger bar, a resize) makes the region wrong. */
    at: { rect: topRect(el), w: window.innerWidth, h: window.innerHeight },
    moved(): boolean {
      const now = topRect(el);
      const was = this.at.rect;
      if (window.innerWidth !== this.at.w || window.innerHeight !== this.at.h) return true;
      if (!now || !was) return !!now !== !!was;
      return [now.left - was.left, now.top - was.top, now.width - was.width, now.height - was.height].some((d) => Math.abs(d) > 1);
    },
    canary: null as null | Element,
    canaryOn() {
      if (this.canary) return;
      const host = document.createElement('div');
      host.setAttribute('data-palinurus', 'canary');
      host.style.cssText = `all: initial; position: fixed; left: ${x0}px; top: ${y0}px; width: ${CANARY_PX}px; height: ${CANARY_PX}px; z-index: 2147483647; pointer-events: none;`;
      const root = host.attachShadow({ mode: 'closed' });
      const half = (side: string, color: string) => `<div style="position: absolute; top: 0; ${side}: 0; width: 50%; height: 100%; background: ${color}"></div>`;
      root.innerHTML = half('left', '#000') + half('right', '#fff');
      document.documentElement.appendChild(host);
      this.canary = host;
    },
    canaryOff() {
      this.canary?.remove();
      this.canary = null;
    },
    probe: null as null | { el: HTMLInputElement; value: string; start: number | null; end: number | null; dir: 'forward' | 'backward' | 'none' | null },
    drawn,
    textField,
    hide(scope: PixelScope) {
      // A text field's label is not what a person sees of what is typed there: only the field and its drawings count.
      const parts = scope === 'drawn' ? this.drawn : scope === 'frame' && this.textField ? [this.set[0], ...this.drawn] : this.set;
      for (const e of parts) hideInto(shown, e);
      if (scope === 'frame' && this.frame) hideInto(shown, this.frame);
    },
    restore() {
      this.canaryOff();
      putBack(shown);
    },
    restoreAll() {
      this.canaryOff();
      this.restore();
      putBack(marks);
      this.unprobe();
    },
    unprobe() {
      const pr = this.probe;
      if (!pr) return;
      this.probe = null;
      const proto = (pr.el.ownerDocument.defaultView as any)?.[pr.el.tagName === 'TEXTAREA' ? 'HTMLTextAreaElement' : 'HTMLInputElement']?.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(pr.el, pr.value);
      try {
        // Setting the value leaves the cursor at its end; only another selection is put back (setSelectionRange fires a select event).
        if (pr.start != null && pr.end != null && (pr.start !== pr.el.selectionStart || pr.end !== pr.el.selectionEnd)) pr.el.setSelectionRange(pr.start, pr.end, pr.dir ?? undefined);
      } catch {
        /* a type without a selection */
      }
    },
  };
  // Our own locate highlight is not the page: out of every picture.
  for (const m of Array.from(document.querySelectorAll('[data-palinurus="highlight"]'))) hideInto(marks, m);
  W.__bpPixel = state;
  if (!(x1 > x0 && y1 > y0) || !Number.isFinite(left)) {
    state.restoreAll();
    return { applies: true };
  }
  return {
    applies: true,
    mode,
    frame: useFrame,
    drawn: drawn.length > 0,
    dots: textField && el.tagName === 'INPUT' && input.type === 'password',
    canary: CANARY_PX,
    region: { x: x0 + Math.round(window.top?.scrollX ?? window.scrollX), y: y0 + Math.round(window.top?.scrollY ?? window.scrollY), width: x1 - x0, height: y1 - y0 },
  };
}

/**
 * Hides the set kept by preparePixelCheck (true; scope 'drawn': only what is drawn for the control,
 * 'frame': the control, what is drawn for it and its field frame) or puts every
 * element's own `style` attribute back (false). Shows our marker with the change. Resolves after the
 * page has painted, to true when it was applied, false when it was not (the layout moved, nothing to hide).
 */
export function hidePixelSet(hide: boolean, scope: PixelScope = 'set'): Promise<boolean> | boolean {
  const state = (window as any).__bpPixel;
  if (!state) return false;
  if (!hide) {
    state.restore();
    return true;
  }
  if (state.moved()) return false;
  state.hide(scope);
  state.canaryOn();
  return state.paint();
}

/**
 * Puts a probe text into the text field kept by preparePixelCheck (true) through the native value
 * setter, so no event fires and the page's scripts see nothing, or puts back the exact value and
 * selection it had (false).
 */
export function probePixelValue(on: boolean): Promise<boolean> | boolean {
  const state = (window as any).__bpPixel;
  if (!state) return false;
  if (!on) {
    state.unprobe();
    state.canaryOff();
    return true;
  }
  const el = state.set[0] as HTMLInputElement | HTMLTextAreaElement;
  if (state.probe || !el || (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA') || state.moved()) return false;
  let start: number | null = null;
  let end: number | null = null;
  let dir: 'forward' | 'backward' | 'none' | null = null;
  try {
    start = el.selectionStart;
    end = el.selectionEnd;
    dir = el.selectionDirection;
  } catch {
    /* a type without a selection */
  }
  state.probe = { el, value: el.value, start, end, dir };
  const numeric = el.tagName === 'INPUT' && (el as HTMLInputElement).type === 'number';
  const text = numeric ? '8888888888' : 'WWWW8888 '.repeat(8);
  const proto = (el.ownerDocument.defaultView as any)?.[el.tagName === 'TEXTAREA' ? 'HTMLTextAreaElement' : 'HTMLInputElement']?.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, text);
  // Not applied (the page took the value property over): nothing was probed.
  if (el.value !== text) {
    state.unprobe();
    return false;
  }
  state.canaryOn();
  return state.paint();
}

/** Puts the page back as it was before the check, even when it stopped halfway. */
export function endPixelCheck(): void {
  const W = window as any;
  W.__bpPixel?.restoreAll?.();
  delete W.__bpPixel;
}
