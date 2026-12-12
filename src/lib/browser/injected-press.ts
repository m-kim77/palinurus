/**
 * Injected into the page (serialized with Function.toString(), so every function here is
 * self-contained): where a press would send the page, read before the press, for the site limit.
 * A form's action (or its button's formaction), a link's address and an option whose value is an
 * address can be read; what a script does on a key or a change cannot, and is caught afterwards.
 */

/** A press on an element of the snapshot (top frame and its same-origin frames). */
export type PressRequest = { kind: 'enter'; ref: number } | { kind: 'select'; ref: number; option: string };

/** Where a press would go, as far as the page shows it. */
export interface PressWhere {
  /** The element is still on the page. */
  found: boolean;
  /** The address of the document the press acts in. */
  frameUrl: string;
  /** Absolute addresses the press would load (a link, a form's action), when the page shows them. */
  to: string[];
  /** Choosing an option: the address the option holds as its value (a "jump menu" opens it). */
  optionTo?: string;
}

/** What one frame says about the keyboard focus (see focusedPressTarget). */
export interface FocusReport extends PressWhere {
  /** The focused element is in this frame. */
  holdsFocus: boolean;
  /** The focus is inside a frame this document cannot look into: that frame's address. */
  innerFrame?: string;
}

/** Where Enter in [ref] would send its form, or where choosing `option` in the select [ref] would go. */
export function pressTargets(req: PressRequest): PressWhere {
  const W = window as unknown as { __bp?: { refs?: (WeakRef<Element> | undefined)[] } };
  const el = W.__bp?.refs?.[req.ref - 1]?.deref();
  if (!el || !el.isConnected) return { found: false, frameUrl: location.href, to: [] };
  const doc = el.ownerDocument;
  const abs = (raw: string): string => {
    try {
      return new URL(raw, doc.baseURI).href;
    } catch {
      return '';
    }
  };
  const isSubmit = (n: Element): boolean => (n.tagName === 'BUTTON' && (n as HTMLButtonElement).type === 'submit') || (n.tagName === 'INPUT' && /^(submit|image)$/i.test((n as HTMLInputElement).type));
  // Attributes, not properties: an <input name="action"> inside the form takes over `form.action`.
  const formTo = (form: HTMLFormElement, submitter: Element | null | undefined): string => {
    const method = (submitter?.getAttribute('formmethod') || form.getAttribute('method') || '').toLowerCase();
    if (method === 'dialog') return '';
    const action = submitter?.getAttribute('formaction') || form.getAttribute('action') || '';
    return action ? abs(action) : doc.URL;
  };
  const formOf = (n: Element): HTMLFormElement | null => (n as HTMLInputElement).form ?? n.closest('form');
  const to: string[] = [];
  let optionTo = '';
  if (req.kind === 'enter') {
    // Enter in a field sends its form; a textarea or an editable block takes the new line instead.
    const form = el.tagName === 'TEXTAREA' || (el as HTMLElement).isContentEditable ? null : formOf(el);
    if (form) to.push(formTo(form, Array.from(form.elements).find(isSubmit)));
  } else if (el.tagName === 'SELECT') {
    const sel = el as HTMLSelectElement;
    const wanted = req.option.trim().toLowerCase();
    const options = Array.from(sel.options);
    const opt = options.find((o) => o.value.toLowerCase() === wanted || o.text.trim().toLowerCase() === wanted) || options.find((o) => o.text.toLowerCase().includes(wanted));
    // A "jump menu": the value is the address a change handler opens.
    const value = opt?.value.trim() ?? '';
    if (/^(https?:)?\/\//i.test(value)) optionTo = abs(value);
    // A change handler may send the select's form.
    const form = formOf(sel);
    if (form) to.push(formTo(form, null));
  }
  return { found: true, frameUrl: doc.URL, to: to.filter(Boolean), ...(optionTo ? { optionTo } : {}) };
}

/**
 * Run in every frame: whether this frame holds the keyboard focus, and where Enter (or Space) on
 * the focused element would go. A frame holds it when its focused element is not a frame; with
 * the window in the background (document.hasFocus() is false then) a focused element still counts.
 */
export function focusedPressTarget(key: 'enter' | 'space'): FocusReport {
  const abs = (raw: string, doc: Document): string => {
    try {
      return new URL(raw, doc.baseURI).href;
    } catch {
      return '';
    }
  };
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
  const report: FocusReport = { found: true, holdsFocus: false, frameUrl: location.href, to: [] };
  if (!a) return report;
  if (a.tagName === 'IFRAME' || a.tagName === 'FRAME') {
    // A frame this document cannot look into holds the focus: its own script answers for it.
    const src = (a as HTMLIFrameElement).src || a.getAttribute('src') || '';
    return { ...report, innerFrame: abs(src, a.ownerDocument) || src };
  }
  const idle = a === document.body || a === document.documentElement;
  const holdsFocus = idle ? document.hasFocus() : true;
  const doc = a.ownerDocument;
  const isSubmit = (n: Element): boolean => (n.tagName === 'BUTTON' && (n as HTMLButtonElement).type === 'submit') || (n.tagName === 'INPUT' && /^(submit|image)$/i.test((n as HTMLInputElement).type));
  const formTo = (form: HTMLFormElement, submitter: Element | null | undefined): string => {
    const method = (submitter?.getAttribute('formmethod') || form.getAttribute('method') || '').toLowerCase();
    if (method === 'dialog') return '';
    const action = submitter?.getAttribute('formaction') || form.getAttribute('action') || '';
    return action ? abs(action, doc) : doc.URL;
  };
  const to: string[] = [];
  const link = a.closest('a[href], area[href]') as HTMLAnchorElement | null;
  const button = a.closest('button, input[type=submit], input[type=image], input[type=button], input[type=reset]');
  // Enter in a field sends its form (a textarea takes the new line instead).
  const field = a.tagName === 'INPUT' || a.tagName === 'SELECT';
  const form = (a as HTMLInputElement).form ?? a.closest('form');
  if (key === 'enter' && link) to.push(link.href);
  else if (button) {
    const f = (button as HTMLButtonElement).form;
    if (f && isSubmit(button)) to.push(formTo(f, button));
  } else if (key === 'enter' && field && form) to.push(formTo(form, Array.from(form.elements).find(isSubmit)));
  return { ...report, holdsFocus, frameUrl: doc.URL, to: to.filter(Boolean) };
}

/** The address of this frame's document. */
export function frameAddress(): string {
  return location.href;
}
