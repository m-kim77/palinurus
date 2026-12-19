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
  /** A person looking at the page cannot see it: actions that write or click refuse it. */
  concealed?: true;
}

export { domSnapshot, type PageSnapshot, type SnapshotElement } from './injected-snapshot';

export interface ElementPoint {
  ok: boolean;
  error?: string;
  x?: number;
  y?: number;
  tag?: string;
  covered?: string;
  /** The visible name of what covers the point (its nearest button or link), for the risky-action check. */
  coveredLabel?: string;
  /** Where a press on what covers the point goes (its link, or its submit button's form), for the site limit. */
  coveredTo?: string;
  /** The point is covered by a frame this page cannot look into: that frame's address, for the site limit. */
  coveredFrame?: string;
  /** What a press on the element is: a text field takes typing, a control acts when pressed. */
  kind?: 'field' | 'control' | 'other';
  draggable?: boolean;
  inView?: boolean;
  /** The top window's viewport size, to tell whether a point computed from x/y is on the screen. */
  viewport?: { w: number; h: number };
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
  if (btn?.form && (btn.type === 'submit' || btn.type === 'image')) {
    // Attributes, not properties: an <input name="action"> inside the form takes over `form.action`.
    // And not `btn.formAction`: without a formaction attribute it is the page's own address, never empty.
    const action = btn.getAttribute('formaction') || btn.form.getAttribute('action') || '';
    // Relative to the element's own document: it may sit in a same-origin frame.
    const doc = btn.ownerDocument;
    try {
      return action ? new URL(action, doc.baseURI).href : doc.URL;
    } catch {
      return '';
    }
  }
  return '';
}

/** refuseHidden: the caller will act on the element (click, type), so one a person cannot see is refused. */
export function locateRef(ref: number, highlight: boolean, scroll = true, refuseHidden = false): ElementPoint {
  const W = window as any;
  const original: Element | undefined = W.__bp?.refs?.[ref - 1]?.deref();
  if (!original || !original.isConnected) {
    return { ok: false, error: `ref ${ref} not found on the current page. Call get_page to get fresh refs.` };
  }
  if (refuseHidden && W.__bp?.meta?.[ref - 1]?.concealed) return { ok: false, error: `Element [${ref}] is hidden from people on this page (tiny, transparent or clipped). Palinurus does not fill, check or click hidden elements; tell the user about it instead.` };
  let el: Element = original;
  if (scroll) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as ScrollBehavior });
  // Custom-styled checkboxes/radios (Naver Forms, many UI kits) hide the real <input> (zero size or
  // parked off-screen) and draw a label instead. A click at the input's own point then hits nothing,
  // so aim at its label (or wrapper): clicking that toggles the input the way a person's click does.
  const tag = original.tagName.toLowerCase();
  const inputType = tag === 'input' ? (original as HTMLInputElement).type : '';
  if (inputType === 'checkbox' || inputType === 'radio') {
    const b = original.getBoundingClientRect();
    const cx = b.left + b.width / 2;
    const cy = b.top + b.height / 2;
    const unreachable = b.width < 4 || b.height < 4 || (scroll && (cx < 0 || cy < 0 || cx > window.innerWidth || cy > window.innerHeight));
    if (unreachable) {
      const input = original as HTMLInputElement;
      // The wrapper only counts when it belongs to this input alone, so the click cannot pick another option.
      const parent = original.parentElement;
      const ownWrapper = parent && parent.querySelectorAll('input[type=checkbox], input[type=radio]').length === 1 ? parent : null;
      const candidates: (Element | null | undefined)[] = [input.labels?.[0], original.closest('label'), ownWrapper];
      const proxy = candidates.find((c) => {
        if (!c) return false;
        const pb = c.getBoundingClientRect();
        return pb.width >= 8 && pb.height >= 8;
      });
      if (proxy) {
        el = proxy;
        if (scroll) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as ScrollBehavior });
      }
    }
  }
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
  let coveredLabel: string | undefined;
  let coveredTo: string | undefined;
  let coveredFrame: string | undefined;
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
    // A press at the point acts on what covers it: name the control it would press.
    const press = top.closest('button, a[href], input, select, summary, [role=button], [role=link], [role=menuitem], [onclick]') ?? top;
    coveredLabel = [press.getAttribute('aria-label'), (press as HTMLInputElement).value, press.textContent, press.getAttribute('title'), press.getAttribute('data-testid'), press.id]
      .map((x) => (typeof x === 'string' ? x.replace(/\s+/g, ' ').trim() : ''))
      .filter(Boolean)
      .join(' · ')
      .slice(0, 200);
    // Where the press on the cover goes: a frame of another site, its link, or its form's action.
    if (top.tagName === 'IFRAME' || top.tagName === 'FRAME') coveredFrame = (top as HTMLIFrameElement).src || top.getAttribute('src') || '';
    else {
      const link = top.closest('a[href], area[href]') as HTMLAnchorElement | null;
      const sub = top.closest('button, input') as HTMLButtonElement | HTMLInputElement | null;
      if (link) coveredTo = link.href;
      else if (sub?.form && (sub.type === 'submit' || sub.type === 'image')) {
        const action = sub.getAttribute('formaction') || sub.form.getAttribute('action') || '';
        try {
          coveredTo = action ? new URL(action, sub.ownerDocument.baseURI).href : sub.ownerDocument.URL;
        } catch {
          coveredTo = undefined;
        }
      }
    }
  }
  const TEXT_INPUT = /^(text|search|email|tel|url|password|number|date|time|datetime-local|month|week|color|range|)$/;
  const isFieldEl = (n: Element): boolean =>
    n.tagName === 'TEXTAREA' || (n.tagName === 'INPUT' && TEXT_INPUT.test(((n as HTMLInputElement).getAttribute('type') ?? '').toLowerCase())) || (n as HTMLElement).isContentEditable || /^(textbox|searchbox|combobox|spinbutton)$/.test(n.getAttribute('role') ?? '');
  const kind: 'field' | 'control' | 'other' =
    isFieldEl(el) || !!el.querySelector('input:not([type=button]):not([type=submit]):not([type=reset]):not([type=image]):not([type=checkbox]):not([type=radio]):not([type=file]):not([type=hidden]), textarea, [contenteditable=true], [contenteditable=""]')
      ? 'field'
      : el.matches('button, a[href], input, select, summary, [role=button], [role=link], [role=menuitem], [role=menuitemcheckbox], [role=checkbox], [role=switch], [role=tab], [role=option]') || !!el.closest('button, a[href], [role=button], [role=link], [role=menuitem]')
        ? 'control'
        : 'other';
  if (highlight) {
    const box = document.createElement('div');
    box.setAttribute('data-palinurus', 'highlight');
    Object.assign(box.style, {
      position: 'fixed', left: r.left + dx - 3 + 'px', top: r.top + dy - 3 + 'px', width: r.width + 6 + 'px',
      height: r.height + 6 + 'px', border: '2px solid #ff5a1f', borderRadius: '4px', background: 'rgba(255,90,31,0.12)',
      zIndex: '2147483647', pointerEvents: 'none', transition: 'opacity .4s',
    });
    document.documentElement.appendChild(box);
    setTimeout(() => (box.style.opacity = '0'), 700);
    setTimeout(() => box.remove(), 1200);
  }
  const draggable = (el as HTMLElement).draggable === true || el.getAttribute('draggable') === 'true';
  const inView = x >= 0 && y >= 0 && x <= window.innerWidth && y <= window.innerHeight;
  return { ok: true, x, y, tag: el.tagName.toLowerCase(), covered, coveredLabel, coveredTo, coveredFrame, kind, draggable, inView, viewport: { w: window.innerWidth, h: window.innerHeight }, target: W.__bp?.meta?.[ref - 1] };
}

/**
 * Searches the document (and same-origin iframes) for elements matching `query` by text, label,
 * placeholder, test id, id or href — even beyond the 150-element snapshot cap — and registers
 * them in window.__bp so the returned [ref] numbers can be used immediately by click/type/drag.
 */
export function findElements(query: string, max = 20): { ref: number; role: string; name: string; tag: string; hint?: string; inView: boolean; concealed?: true }[] {
  const W = window as any;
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
  const CREDENTIAL_PARAM = /([?&#;][^=&#]*(?:token|secret|pass|key|auth|session|sid|sig|code|csrf|xsrf|jwt|nonce|ticket)[^=&#]*=)[^&#]*/gi;
  const isPasswordLike = (el: Element): boolean => {
    if (el.tagName !== 'INPUT') return false;
    const input = el as HTMLInputElement;
    if (input.type === 'password') {
      wasPassword.add(input);
      return true;
    }
    if (wasPassword.has(input) || /password|one-time-code/i.test(input.getAttribute('autocomplete') ?? '')) return true;
    return passwordName(input.name) || passwordName(input.id);
  };
  const q = query.trim().toLowerCase();
  if (!q) return [];
  if (!W.__bp) W.__bp = { refs: [], meta: [] };
  const refs: WeakRef<Element>[] = W.__bp.refs;
  const meta: ElementMeta[] = W.__bp.meta;

  const existingRef = (el: Element): number => {
    for (let i = 0; i < refs.length; i++) {
      if (refs[i]?.deref() === el) return i + 1;
    }
    return 0;
  };
  const clean = (s: string | null | undefined, n = 80) => {
    const t = (s ?? '').replace(/\s+/g, ' ').trim();
    return t.length > n ? t.slice(0, n - 1) + '…' : t;
  };
  const roleOf = (el: Element): string => {
    const r = el.getAttribute('role');
    if (r) return r;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      const tp = (el as HTMLInputElement).type;
      if (tp === 'checkbox') return 'checkbox';
      if (tp === 'radio') return 'radio';
      if (tp === 'submit' || tp === 'button' || tp === 'reset') return 'button';
      return 'textbox';
    }
    return tag;
  };
  const isInput = (el: Element) => el.tagName === 'INPUT' || el.tagName === 'TEXTAREA';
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
  const nameOf = (el: Element): string => {
    const aria = el.getAttribute('aria-label');
    if (aria) return clean(aria);
    if (isInput(el)) {
      const inp = el as HTMLInputElement;
      if (inp.labels?.length) return clean(inp.labels[0].innerText);
      if (inp.placeholder) return clean(inp.placeholder);
    }
    const title = el.getAttribute('title') || el.getAttribute('alt');
    if (title) return clean(title);
    return clean((el as HTMLElement).innerText || el.textContent);
  };
  const hintOf = (el: Element): { hint?: string; hintAttr?: string } => {
    for (const attr of ['data-testid', 'data-test', 'data-cy', 'data-qa', 'id', 'name']) {
      const v = el.getAttribute(attr);
      if (v) return { hint: v, hintAttr: attr };
    }
    return {};
  };

  const docs: Document[] = [document];
  for (let i = 0; i < docs.length; i++) {
    for (const f of Array.from(docs[i].querySelectorAll('iframe, frame'))) {
      try {
        const d = (f as HTMLIFrameElement).contentDocument;
        if (d?.body && !docs.includes(d)) docs.push(d);
      } catch {
        /* cross-origin */
      }
    }
  }

  const SELECTOR =
    'a[href],button,input:not([type=hidden]),select,textarea,summary,label,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[role=combobox],[role=textbox],[role=searchbox],[role=slider],[contenteditable=""],[contenteditable=true],[onclick],[draggable=true],[data-testid],[data-test],[data-cy],[data-qa],img,h1,h2,h3,h4,li,td,th';
  const results: { ref: number; role: string; name: string; tag: string; hint?: string; inView: boolean; concealed?: true }[] = [];
  const seen = new Set<Element>();
  const vh = window.innerHeight;
  const vw = window.innerWidth;

  for (const doc of docs) {
    for (const el of Array.from(doc.querySelectorAll(SELECTOR))) {
      if (results.length >= max) break;
      if (seen.has(el)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) continue;
      const st = (doc.defaultView ?? window).getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) continue;
      if (W.__bpPersonalEls?.has(el)) continue;
      const name = nameOf(el);
      const { hint, hintAttr } = hintOf(el);
      // Credential-named query and fragment values are not searched: hits would spell them out.
      // A credential in the address (user-info or a credential-named parameter) is never searched.
      const href = (el.getAttribute('href') ?? '').replace(/^([a-z][\w+.-]*:\/\/)[^/?#@]*@/i, '$1').replace(CREDENTIAL_PARAM, '$1');
      // A field filled from the vault, or a password field (also one switched to text), is never searched by value.
      const hidden = isPasswordLike(el) || !!W.__bpSecretEls?.has(el);
      const val = isInput(el) && !hidden ? ((el as HTMLInputElement).value ?? '') : '';
      const hay = `${name} ${hint ?? ''} ${href} ${val}`.toLowerCase();
      if (!hay.includes(q)) continue;
      seen.add(el);
      const role = roleOf(el);
      const tag = el.tagName.toLowerCase();
      let ref = existingRef(el);
      const hiddenFromPeople = concealed(el);
      if (!ref) {
        const frames = framePath(el);
        refs.push(new WeakRef(el));
        meta.push({
          role,
          name,
          tag,
          ...(hiddenFromPeople ? { concealed: true as const } : {}),
          ...(el.tagName === 'INPUT' ? { inputType: (el as HTMLInputElement).type } : {}),
          ...(hint ? { hint, hintAttr } : {}),
          ...(frames.length ? { frames } : {}),
        });
        ref = refs.length;
      }
      const inView = rect.bottom > 0 && rect.top < vh && rect.right > 0 && rect.left < vw;
      results.push({ ref, role, name, tag, ...(hint ? { hint } : {}), inView, ...(hiddenFromPeople ? { concealed: true as const } : {}) });
    }
    if (results.length >= max) break;
  }
  return results;
}

/**
 * Atomically verifies the element's actual frame origin, visibility (not covered by another element /
 * clickjacking overlay) and password-field requirement, then sets the value directly on the target
 * element's DOM property (avoiding focus-hijack or TOCTOU via mouseClick + insertText).
 */
export function fillSavedDirect(
  ref: number,
  value: string,
  requirePassword: boolean,
  allowedOrigins: string[],
  personal = false,
): { ok: boolean; error?: string; target?: ElementMeta } {
  const W = window as any;
  const el: Element | undefined = W.__bp?.refs?.[ref - 1]?.deref();
  if (!el || !el.isConnected) {
    return { ok: false, error: `ref ${ref} not found on the current page. Call get_page to get fresh refs.` };
  }
  if (W.__bp?.meta?.[ref - 1]?.concealed) return { ok: false, error: `Element [${ref}] is hidden from people on this page (tiny, transparent or clipped). Palinurus does not fill, check or click hidden elements; tell the user about it instead.` };
  let origin = '';
  try {
    const raw = el.ownerDocument.location?.origin;
    origin = typeof raw === 'string' && /^https?:\/\//i.test(raw) ? raw.toLowerCase() : '';
  } catch {
    origin = '';
  }
  const normalizedAllowed = allowedOrigins.map((o) => o.toLowerCase());
  if (!origin || !normalizedAllowed.includes(origin)) {
    return { ok: false, error: 'origin_mismatch' };
  }
  if (requirePassword && !origin.startsWith('https://')) {
    let isLoopback = false;
    try {
      const u = new URL(origin);
      const h = u.hostname.toLowerCase();
      isLoopback = u.protocol === 'http:' && (h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1');
    } catch {
      isLoopback = false;
    }
    if (!isLoopback) {
      return { ok: false, error: `Refused: secrets require HTTPS (or loopback HTTP), not ${origin}.` };
    }
  }
  const tag = el.tagName.toLowerCase();
  const inputType = tag === 'input' ? ((el as HTMLInputElement).type || 'text').toLowerCase() : undefined;
  if (personal) {
    const autocomplete = el.getAttribute('autocomplete') ?? '';
    // The label the user reads counts too: a field named "f12" under "Card number" is still a card field.
    const labelled = [
      ...Array.from((el as HTMLInputElement).labels ?? []),
      ...(el.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean).map(id => el.ownerDocument.getElementById(id)),
    ].map(l => (l?.textContent ?? '').slice(0, 200));
    const hints = [...['name', 'id', 'aria-label', 'placeholder'].map(k => el.getAttribute(k) ?? ''), ...labelled].join(' ');
    if (W.__bpWasPassword?.has(el) || /password|one-time-code|cc-/i.test(autocomplete) ||
        /card.?(num|no|digits|expir)|(credit|debit).?card|cc.?(num|exp|csc)|account.?(num|no)|cvc|cvv|\biban\b|security.?code|captcha|신용.?카드|체크.?카드|보안.?코드|passw(or)?d|passcode|\b(otp|pin|ssn)\b|카드.?번호|주민.?(등록.?)?번호|계좌.?번호|비밀.?번호|인증.?번호/i.test(hints)) {
      return { ok: false, error: 'This field needs manual input from the user.' };
    }
  }
  if (personal && tag !== 'textarea' && (tag !== 'input' || !['text', 'tel', 'email', 'date', 'number', 'url', 'search'].includes(inputType ?? ''))) {
    return { ok: false, error: 'Personal information needs a regular input field.' };
  }
  if (requirePassword && (tag !== 'input' || inputType !== 'password')) {
    return { ok: false, error: `Target is not a password field (<${tag}${inputType ? ` type="${inputType}"` : ''}>).` };
  }
  if (requirePassword || personal) {
    const form: HTMLFormElement | null = (el as HTMLInputElement).form ?? el.closest('form');
    if (form) {
      const baseHref =
        (el.ownerDocument.baseURI && /^https?:\/\//i.test(el.ownerDocument.baseURI)
          ? el.ownerDocument.baseURI
          : el.ownerDocument.location?.href) || origin;
      const checkActionUrl = (raw: string | null | undefined, label: string): string | undefined => {
        const trimmed = (raw ?? '').trim();
        if (!trimmed) return undefined;
        try {
          const resolved = new URL(trimmed, baseHref);
          if ((resolved.protocol !== 'http:' && resolved.protocol !== 'https:') || resolved.origin.toLowerCase() !== origin) {
            return `Refused: ${label} submits to another origin (${resolved.origin && resolved.origin !== 'null' ? resolved.origin : resolved.protocol}).`;
          }
        } catch {
          return `Refused: ${label} has an invalid URL.`;
        }
        return undefined;
      };
      const formErr = checkActionUrl(form.getAttribute('action'), 'form action');
      if (formErr) return { ok: false, error: formErr };
      const submits = Array.from(
        el.ownerDocument.querySelectorAll('button[formaction], input[type=submit][formaction], input[type=image][formaction]'),
      );
      for (const btn of submits) {
        if (btn.tagName === 'BUTTON') {
          const bt = (btn.getAttribute('type') ?? '').toLowerCase();
          if (bt === 'button' || bt === 'reset') continue;
        }
        const ownerForm = (btn as HTMLButtonElement).form ?? btn.closest('form');
        if (ownerForm !== form) continue;
        const btnErr = checkActionUrl(btn.getAttribute('formaction'), 'submit button formAction');
        if (btnErr) return { ok: false, error: btnErr };
      }
    }
  }
  if (tag !== 'input' && tag !== 'textarea' && !(el as HTMLElement).isContentEditable) {
    return { ok: false, error: `[${ref}] is not an editable field (<${tag}>).` };
  }
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as ScrollBehavior });
  // Check whether an overlay / cross-origin iframe covers the element (clickjacking guard).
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
    return { ok: false, error: `Refused: [${ref}] is covered by another element (${top.tagName.toLowerCase()}).` };
  }
  const win = el.ownerDocument.defaultView ?? window;
  if (tag === 'input' || tag === 'textarea') {
    const proto = tag === 'textarea' ? (win as any).HTMLTextAreaElement?.prototype : (win as any).HTMLInputElement?.prototype;
    const setter = proto && Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, value);
    else (el as HTMLInputElement).value = value;
  } else {
    (el as HTMLElement).textContent = value;
  }
  if (personal) {
    // Some forms replace the node synchronously on input. Re-identify only a unique
    // field within the original document/shadow root, never by its personal value.
    const selectors: WeakMap<Node, Set<string>> = W.__bpPersonalSelectors ??= new WeakMap();
    const protectedFields: WeakSet<Element> = W.__bpPersonalEls ??= new class extends WeakSet<Element> {
      override has(candidate: Element) {
        if (super.has(candidate)) return true;
        if (!['INPUT', 'TEXTAREA'].includes(candidate.tagName)) return false;
        const root = candidate.getRootNode() as Document | ShadowRoot;
        for (const selector of selectors.get(root) ?? []) {
          if (candidate.matches(selector) && root.querySelectorAll(selector).length === 1) {
            this.add(candidate);
            return true;
          }
        }
        return false;
      }
    }();
    protectedFields.add(el);
    const root = el.getRootNode() as Document | ShadowRoot;
    for (const attr of ['id', 'data-testid', 'name', 'aria-label']) {
      const key = el.getAttribute(attr);
      if (!key || !/^[\p{L}\p{N}_.:@ -]{1,128}$/u.test(key)) continue;
      const selector = `${tag}[${attr}="${key}"]`;
      if (root.querySelectorAll(selector).length !== 1) continue;
      selectors.set(root, (selectors.get(root) ?? new Set()).add(selector));
      break;
    }
  }
  if (requirePassword) {
    const secretEls: WeakSet<Element> = W.__bpSecretEls ?? (W.__bpSecretEls = new WeakSet<Element>());
    secretEls.add(el);
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  (el as HTMLElement).focus?.();
  return { ok: true, target: W.__bp?.meta?.[ref - 1] };
}

/**
 * Returns the actual frame origin (`ownerDocument.location.origin`) and input type of [ref],
 * used by fill_saved to enforce origin matching and password-only secret entry.
 */
export function refOriginInfo(ref: number): { ok: boolean; origin?: string; inputType?: string; tag?: string; formActionError?: string; error?: string } {
  const W = window as any;
  const el: Element | undefined = W.__bp?.refs?.[ref - 1]?.deref();
  if (!el || !el.isConnected) {
    return { ok: false, error: `ref ${ref} not found on the current page. Call get_page to get fresh refs.` };
  }
  let origin = '';
  try {
    const raw = el.ownerDocument.location?.origin;
    origin = typeof raw === 'string' && /^https?:\/\//i.test(raw) ? raw.toLowerCase() : '';
  } catch {
    origin = '';
  }
  const tag = el.tagName.toLowerCase();
  const inputType = tag === 'input' ? ((el as HTMLInputElement).type || 'text').toLowerCase() : undefined;
  let formActionError: string | undefined;
  if (origin) {
    const form: HTMLFormElement | null = (el as HTMLInputElement).form ?? el.closest('form');
    if (form) {
      const baseHref =
        (el.ownerDocument.baseURI && /^https?:\/\//i.test(el.ownerDocument.baseURI)
          ? el.ownerDocument.baseURI
          : el.ownerDocument.location?.href) || origin;
      const checkActionUrl = (raw: string | null | undefined, label: string): string | undefined => {
        const trimmed = (raw ?? '').trim();
        if (!trimmed) return undefined;
        try {
          const resolved = new URL(trimmed, baseHref);
          if ((resolved.protocol !== 'http:' && resolved.protocol !== 'https:') || resolved.origin.toLowerCase() !== origin) {
            return `Refused: ${label} submits to another origin (${resolved.origin && resolved.origin !== 'null' ? resolved.origin : resolved.protocol}).`;
          }
        } catch {
          return `Refused: ${label} has an invalid URL.`;
        }
        return undefined;
      };
      formActionError = checkActionUrl(form.getAttribute('action'), 'form action');
      if (!formActionError) {
        const submits = Array.from(
          el.ownerDocument.querySelectorAll('button[formaction], input[type=submit][formaction], input[type=image][formaction]'),
        );
        for (const btn of submits) {
          if (btn.tagName === 'BUTTON') {
            const bt = (btn.getAttribute('type') ?? '').toLowerCase();
            if (bt === 'button' || bt === 'reset') continue;
          }
          const ownerForm = (btn as HTMLButtonElement).form ?? btn.closest('form');
          if (ownerForm !== form) continue;
          formActionError = checkActionUrl(btn.getAttribute('formaction'), 'submit button formAction');
          if (formActionError) break;
        }
      }
    }
  }
  return { ok: true, origin, inputType, tag, ...(formActionError ? { formActionError } : {}) };
}

/** Temporarily hides active secret strings in DOM text, Shadow DOM, and visible inputs before taking a vision screenshot. */
export function maskDomSecrets(secrets: string[]): number {
  const list = [...new Set(secrets.filter((s) => s.length >= 3))].sort((a, b) => b.length - a.length);
  const W = window as any;
  // Fields filled from the vault (fill_saved, fill_identity) are hidden whole: a value too short
  // to look for as text (a 2-character name) must not show up in a screenshot either.
  const secretEls: WeakSet<Element> | undefined = W.__bpSecretEls;
  // A password field a page switched to text shows its value in the picture: hidden whole, like a vault field.
  const wasPassword: WeakSet<Element> | undefined = W.__bpWasPassword;
  // PASSWORD_NAME: the same in every injected copy (tests/unit/password-name.test.ts compares them).
  const PASSWORD_WORD = /password|passwd|passcode|passphrase|secret/i;
  const PASSWORD_TOKEN = /^(?:pass|pin|otp)\d*$|pwd?\d*$/;
  // Split at separators and camelCase humps: userPwd, user_pw, loginPw1; not passport or bypass.
  const passwordName = (name = '') => PASSWORD_WORD.test(name) || name.replace(/([a-z\d])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z\d]+/).some((t) => PASSWORD_TOKEN.test(t));
  // PASSWORD_NAME end
  const shownPassword = (inp: HTMLInputElement | HTMLTextAreaElement): boolean =>
    inp.tagName === 'INPUT' && (!!wasPassword?.has(inp) || /password|one-time-code/i.test(inp.getAttribute('autocomplete') ?? '') || passwordName(inp.name) || passwordName(inp.id));
  const saved: { kind: 'text' | 'input'; node: any; prev: string }[] = [];
  const maskText = (s: string) => {
    let out = s;
    for (const v of list) if (out.includes(v)) out = out.split(v).join('••••');
    return out;
  };
  const seenRoots = new Set<Node>();
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      const cur = node.nodeValue ?? '';
      const masked = maskText(cur);
      if (masked !== cur) {
        saved.push({ kind: 'text', node, prev: cur });
        node.nodeValue = masked;
      }
      return;
    }
    if (node.nodeType === 1) {
      const el = node as HTMLElement;
      const tag = el.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') {
        const inp = el as HTMLInputElement | HTMLTextAreaElement;
        if (!(tag === 'INPUT' && (inp as HTMLInputElement).type === 'password')) {
          const cur = inp.value;
          const masked = cur && (secretEls?.has(inp) || shownPassword(inp)) ? '••••' : maskText(cur);
          if (masked !== cur) {
            saved.push({ kind: 'input', node: inp, prev: cur });
            inp.value = masked;
          }
        }
      }
      if (el.shadowRoot && !seenRoots.has(el.shadowRoot)) {
        seenRoots.add(el.shadowRoot);
        walk(el.shadowRoot);
      }
      if (tag === 'IFRAME' || tag === 'FRAME') {
        try {
          const d = (el as HTMLIFrameElement).contentDocument;
          if (d?.body && !seenRoots.has(d.body)) {
            seenRoots.add(d.body);
            walk(d.body);
          }
        } catch {
          /* cross-origin */
        }
      }
    }
    for (let c = node.firstChild; c; c = c.nextSibling) walk(c);
  };
  if (document.body) {
    seenRoots.add(document.body);
    walk(document.body);
  }
  W.__bpRedacted = saved;
  return saved.length;
}

/** Restores DOM nodes temporarily masked by maskDomSecrets. */
export function restoreDomSecrets(): void {
  const W = window as any;
  const saved: { kind: 'text' | 'input'; node: any; prev: string }[] | undefined = W.__bpRedacted;
  delete W.__bpRedacted;
  if (!saved) return;
  for (const entry of saved) {
    try {
      if (entry.kind === 'input') entry.node.value = entry.prev;
      else entry.node.nodeValue = entry.prev;
    } catch {
      /* node removed */
    }
  }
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
    // setAttribute: an <input name="target"> inside the form takes over `form.target`.
    form.setAttribute('target', '_self');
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
  if (W.__bp?.meta?.[ref - 1]?.concealed) return { ok: false, error: `Element [${ref}] is hidden from people on this page (tiny, transparent or clipped). Palinurus does not fill, check or click hidden elements; tell the user about it instead.` };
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
 * focusedOnly (Space): only a focused button or link counts; Space in a field types, it never submits.
 */
export function formSubmitLabel(ref: number, focusedOnly = false): string {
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
  // Enter on a focused button or link presses that control itself, in a form or not.
  if (ref <= 0 && el.matches('button, a[href], input[type=submit], input[type=button], input[type=image], [role=button], [role=link], [role=menuitem]')) {
    const own = el.getAttribute('aria-label') || (el as HTMLInputElement).value || el.textContent || el.getAttribute('alt') || el.getAttribute('title') || '';
    return own.replace(/\s+/g, ' ').trim().slice(0, 200);
  }
  if (focusedOnly) return '';
  const form: HTMLFormElement | null = (el as HTMLInputElement).form ?? el.closest('form');
  if (!form) {
    // A message box without a form: Enter does what the button next to it does ("Send").
    const field = el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' || (el as HTMLElement).isContentEditable || /^(textbox|searchbox|combobox)$/.test(el.getAttribute('role') ?? '');
    if (!field) return '';
    const BUTTONS = 'button, input[type=submit], input[type=button], [role=button]';
    let box: Element | null = el.parentElement;
    for (let i = 0; box && i < 6 && !box.querySelector(BUTTONS); i++) box = box.parentElement;
    const near = box ? Array.from(box.querySelectorAll(BUTTONS)) : [];
    // A whole page of buttons says nothing about this field.
    if (!near.length || near.length > 6) return '';
    return near
      .map((n) => (n.getAttribute('aria-label') || (n as HTMLInputElement).value || n.textContent || n.getAttribute('title') || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join(' · ')
      .slice(0, 200);
  }
  const btn = form.querySelector('button[type=submit], input[type=submit], input[type=image], button:not([type])') as HTMLElement | null;
  const name = btn ? btn.getAttribute('aria-label') || (btn as HTMLInputElement).value || btn.textContent || btn.getAttribute('alt') || '' : '';
  // getAttribute('id'), not form.id: a login form with <input name="id"> (Naver's) returns that input for `form.id`.
  return [name, form.getAttribute('aria-label'), form.getAttribute('id'), form.getAttribute('name'), form.getAttribute('action')]
    .map((x) => (x ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' · ')
    .slice(0, 200);
}

/**
 * Whether pressing [ref] (0: the focused element) would hand over a password or payment details:
 * the control is such a field, or its form holds one. Without a form (script-driven pages send
 * what is on the page) such a field anywhere counts once something is typed in it; an empty
 * login box in the page's header does not. A payment provider's card frame on the page counts too.
 */
export function secretFieldNear(ref: number): boolean {
  const W = window as any;
  let el: Element | null | undefined = ref > 0 ? W.__bp?.refs?.[ref - 1]?.deref() : null;
  if (!el) {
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
  if (!el) return false;
  const SECRET = 'input[type=password], input[autocomplete~="current-password" i], input[autocomplete~="new-password" i], input[autocomplete~="one-time-code" i], input[autocomplete^="cc-" i], [autocomplete*=" cc-" i]';
  const NAMED = /card.?(num|no)|cardnumber|cc.?(num|no|exp|csc)|cvc|cvv|security.?code|카드.?번호|유효.?기간|비밀.?번호|passw(or)?d|passcode|pin.?(code|num)/i;
  const isSecret = (f: Element): boolean => f.matches(SECRET) || (f.matches('input, textarea, select') && NAMED.test(`${f.getAttribute('name') ?? ''} ${f.getAttribute('id') ?? ''} ${f.getAttribute('aria-label') ?? ''} ${f.getAttribute('placeholder') ?? ''}`));
  const filled = (f: Element): boolean => !!(f as HTMLInputElement).value;
  if (isSecret(el)) return true;
  // A payment provider's card frame: its fields belong to another site and cannot be read from here.
  const PAY_FRAME = /stripe|paypal|braintree|adyen|checkout\.com|toss|inicis|kcp\.|nicepay|kakaopay|payco|pay\.naver|naverpay|payment|결제|카드|\bcard/i;
  const doc = el.ownerDocument;
  if ([...doc.querySelectorAll('iframe')].some((f) => PAY_FRAME.test(`${f.getAttribute('src') ?? ''} ${f.getAttribute('title') ?? ''} ${f.getAttribute('name') ?? ''}`))) return true;
  // Fields under `root`, through the open shadow roots of components.
  const fieldsIn = (root: ParentNode, depth: number): Element[] => {
    const found = [...root.querySelectorAll('input, textarea, select')];
    if (depth <= 0) return found;
    for (const host of root.querySelectorAll('*')) {
      const shadow = (host as HTMLElement).shadowRoot;
      if (shadow) found.push(...fieldsIn(shadow, depth - 1));
    }
    return found;
  };
  const form: HTMLFormElement | null = (el as HTMLInputElement).form ?? el.closest('form');
  return fieldsIn(form ?? doc, 4).some((f) => isSecret(f) && (!!form || filled(f)));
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
    // Our own highlight box (added before a click, removed ~1s later) and activity indicators are not page activity.
    const ours = (n: Node) => n instanceof Element && /^(highlight|activity|canary)$/.test(n.getAttribute('data-palinurus') ?? '');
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
export function readValue(ref: number): { value: string; type: string; editable: boolean; secret?: boolean } | null {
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
    // `secret`: filled from the vault, so the caller must not repeat the value to the model.
    return { value: el.value, type: el.tagName === 'INPUT' ? (el as HTMLInputElement).type : 'textarea', editable: !el.readOnly && !el.disabled, secret: !!W.__bpSecretEls?.has(el) || !!W.__bpPersonalEls?.has(el) };
  }
  if (el.isContentEditable) return { value: el.innerText, type: 'contenteditable', editable: true };
  const inner = el.querySelector('input,textarea,[contenteditable=true],[contenteditable=""]') as HTMLElement | null;
  if (inner) {
    const v = isText(inner) ? inner.value : inner.innerText;
    return { value: v, type: 'nested', editable: true, secret: !!W.__bpSecretEls?.has(inner) || !!W.__bpPersonalEls?.has(inner) };
  }
  return { value: '', type: el.tagName.toLowerCase(), editable: false };
}

/** Sets an input's value directly (date/time/color/range inputs ignore typed text). */
export function setInputValue(ref: number, value: string): string {
  const W = window as any;
  const el = W.__bp?.refs?.[ref - 1]?.deref() as HTMLInputElement | undefined;
  if (!el || el.tagName !== 'INPUT' || W.__bp?.meta?.[ref - 1]?.concealed) return '';
  // The native setter of the element's own realm, so frameworks' value trackers (React) see the change.
  const proto = (el.ownerDocument.defaultView as any)?.HTMLInputElement?.prototype ?? HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return el.value;
}

/** What fill_form needs to know about the element behind a ref: its kind and, for a checkbox or radio, whether it is ticked. */
export function fieldState(ref: number): { found: false } | { found: true; tag: string; inputType: string; role: string; checked?: boolean; editable?: boolean } {
  const W = window as any;
  const el: Element | undefined = W.__bp?.refs?.[ref - 1]?.deref();
  if (!el || !el.isConnected) return { found: false };
  const tag = el.tagName.toLowerCase();
  const inputType = tag === 'input' ? ((el as HTMLInputElement).type || 'text').toLowerCase() : '';
  const role = (el.getAttribute('role') || '').toLowerCase();
  const aria = el.getAttribute('aria-checked');
  const checked = tag === 'input' && (inputType === 'checkbox' || inputType === 'radio') ? (el as HTMLInputElement).checked : aria === 'true' ? true : aria === 'false' ? false : undefined;
  const editable = (el as HTMLElement).isContentEditable || undefined;
  return { found: true, tag, inputType, role, ...(checked !== undefined ? { checked } : {}), ...(editable ? { editable } : {}) };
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

/** Puts a file (base64 bytes) into a file input, like choosing it in the file dialog. */
export function setFileInput(ref: number, name: string, type: string, base64: string): { ok: boolean; error?: string; count?: number; target?: ElementMeta } {
  const W = window as any;
  const el = W.__bp?.refs?.[ref - 1]?.deref() as HTMLElement | undefined;
  if (!el || !el.isConnected) return { ok: false, error: `ref ${ref} not found on the current page. Call get_page to get fresh refs.` };
  if (W.__bp?.meta?.[ref - 1]?.concealed) return { ok: false, error: `Element [${ref}] is hidden from people on this page (tiny, transparent or clipped). Palinurus does not fill, check or click hidden elements; tell the user about it instead.` };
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
      nth: all.indexOf(input),
      ...(own?.frames ? { frames: own.frames } : {}),
    };
  }
  return { ok: true, count: input.files.length, target };
}
