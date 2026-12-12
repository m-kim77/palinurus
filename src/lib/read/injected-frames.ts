/**
 * Injected into every frame with chrome.scripting.executeScript({ allFrames: true, func }) and
 * serialized with Function.toString(): self-contained, no imports. Each frame reports its own text,
 * its position among the frames (cross-origin parents can still be compared with ===), and the
 * same-origin frames below it it can read directly, so nothing is lost when a frame cannot be scripted.
 */
import type { FrameEntry, FrameReport } from './frames';

export function frameTextReport(): FrameReport {
  const MAX_DEPTH = 3;
  /** Kept in step with FRAME_SEND in frames.ts (no imports here). */
  const SEND_CHARS = 20_000;
  const SEND_ENTRIES = 60;
  const norm = (s: string) => s.replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
  /** Where `win` sits among the frames, from the top page down; null when a parent cannot be walked. */
  const pathOf = (win: Window): number[] | null => {
    const path: number[] = [];
    let cur = win;
    for (let i = 0; i <= MAX_DEPTH + 1 && cur !== cur.top; i++) {
      const parent = cur.parent;
      let idx = -1;
      for (let j = 0; j < parent.frames.length; j++) {
        if (parent.frames[j] === cur) {
          idx = j;
          break;
        }
      }
      if (idx < 0) return null;
      path.unshift(idx);
      cur = parent;
    }
    return cur === cur.top ? path : null;
  };
  /** The top page prefers its main content, as get_page_text always has; a frame gives its whole body. */
  const ownText = (doc: Document, isTop: boolean): string => {
    if (isTop) {
      const root = doc.querySelector('main, article, [role=main]') as HTMLElement | null;
      const src = root && root.innerText.trim().length > 500 ? root : doc.body;
      return norm(src?.innerText ?? '');
    }
    return norm(doc.body?.innerText ?? '');
  };
  const entries: FrameEntry[] = [];
  const hidden: string[] = [];
  const visit = (win: Window, doc: Document, path: number[], isTop: boolean) => {
    if (entries.length >= SEND_ENTRIES) return;
    const text = ownText(doc, isTop);
    const cut = !isTop && text.length > SEND_CHARS;
    entries.push({
      path,
      url: doc.location?.href ?? '',
      text: cut ? text.slice(0, SEND_CHARS) : text,
      ...(cut ? { total: text.length } : {}),
      ...(!isTop && (win.innerWidth < 1 || win.innerHeight < 1) ? { zero: true } : {}),
    });
    if (path.length >= MAX_DEPTH) return;
    doc.querySelectorAll('iframe,frame').forEach((f) => {
      const cw = (f as HTMLIFrameElement).contentWindow;
      if (!cw) return;
      let idx = -1;
      for (let j = 0; j < win.frames.length; j++) {
        if (win.frames[j] === cw) {
          idx = j;
          break;
        }
      }
      if (idx < 0) return;
      const child = [...path, idx];
      const r = f.getBoundingClientRect();
      const st = (doc.defaultView ?? window).getComputedStyle(f);
      if (r.width < 1 || r.height < 1 || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) hidden.push(child.join('.'));
      let cd: Document | null = null;
      try {
        cd = (f as HTMLIFrameElement).contentDocument;
      } catch {
        cd = null;
      }
      if (cd?.body) visit(cw, cd, child, false);
    });
  };
  const path = pathOf(window);
  if (!path || path.length > MAX_DEPTH) return { entries: [], hidden: [] };
  visit(window, document, path, path.length === 0);
  return { entries, hidden };
}
