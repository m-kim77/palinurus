/**
 * Functions injected into the page for screenshot's whole-page modes. Each is serialized with
 * Function.toString(), so each must be fully self-contained: no imports, no outside helpers.
 */

export interface ShotMetrics {
  /** The window scrolls the page (not a container inside it). */
  windowScrolls: boolean;
  /** The scroller's box in the viewport (CSS px): the whole viewport for the window. */
  x: number;
  y: number;
  width: number;
  height: number;
  scrollX: number;
  scrollY: number;
}

/**
 * Where the scroller scrollStep chose last sits in the viewport. Call scrollStep('none') first: it
 * leaves its choice in this isolated world.
 */
export function shotMetrics(): ShotMetrics {
  const W = window as unknown as { __bpScroller?: WeakRef<Element> };
  const root = (document.scrollingElement ?? document.documentElement) as HTMLElement;
  const el = W.__bpScroller?.deref();
  const base = { scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY) };
  if (!el || el === root || !el.isConnected) return { windowScrolls: true, x: 0, y: 0, width: root.clientWidth || window.innerWidth, height: window.innerHeight, ...base };
  const r = el.getBoundingClientRect();
  const x = Math.max(0, r.left);
  const y = Math.max(0, r.top);
  // The container's own content box: without its scrollbar, cut to the viewport.
  const width = Math.min((el as HTMLElement).clientWidth, window.innerWidth - x);
  const height = Math.min((el as HTMLElement).clientHeight, window.innerHeight - y);
  return { windowScrolls: false, x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height), ...base };
}

/**
 * Hides (or shows again) fixed and sticky elements stuck to the top of the viewport, so a header
 * is not repeated in every part when the page is scrolled for the screenshot parts.
 */
export function hideTopFixed(hide: boolean): number {
  const MARK = 'data-bp-shot-hidden';
  if (!hide) {
    const hidden = document.querySelectorAll(`[${MARK}]`);
    hidden.forEach((el) => {
      (el as HTMLElement).style.visibility = el.getAttribute(MARK) ?? '';
      el.removeAttribute(MARK);
    });
    return hidden.length;
  }
  const TOP_BAND = Math.min(200, window.innerHeight / 4);
  let count = 0;
  const all = document.body ? document.body.querySelectorAll('*') : [];
  const limit = Math.min(all.length, 20000);
  for (let i = 0; i < limit; i++) {
    const el = all[i] as HTMLElement;
    const pos = getComputedStyle(el).position;
    if (pos !== 'fixed' && pos !== 'sticky') continue;
    const r = el.getBoundingClientRect();
    if (r.height <= 0 || r.top > TOP_BAND || r.bottom <= 0 || el.hasAttribute(MARK)) continue;
    el.setAttribute(MARK, el.style.visibility);
    el.style.visibility = 'hidden';
    count++;
  }
  return count;
}
