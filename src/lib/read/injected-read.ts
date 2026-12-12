/**
 * Functions injected into the page for load_all and list_images. Each is serialized with
 * Function.toString(), so each must be fully self-contained: no imports, no outside helpers.
 */
import type { RawImage } from './images';

export type ScrollMode = 'none' | 'top' | 'step' | 'bottom';

export interface ScrollState {
  /** A random mark of this document, kept in the extension's isolated world: a new document has another one. */
  token: string;
  url: string;
  /** scrollHeight of the scroller. */
  height: number;
  top: number;
  client: number;
  atBottom: boolean;
  /** "window" or the container scrolled, like "div#feed". */
  scroller: string;
}

/**
 * Scrolls the element that actually scrolls: the window, or the largest scrollable container
 * when the document itself does not scroll. 'step' moves down most of a screen, 'top' and
 * 'bottom' jump, 'none' only measures. The choice of container is kept for the next calls.
 */
export function scrollStep(mode: ScrollMode): ScrollState {
  const W = window as unknown as { __bpReadToken?: string; __bpScroller?: WeakRef<Element> };
  if (!W.__bpReadToken) W.__bpReadToken = `${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  const root = (document.scrollingElement ?? document.documentElement) as HTMLElement;
  const scrollsY = (el: Element) => {
    const oy = getComputedStyle(el).overflowY;
    return el.scrollHeight - el.clientHeight > 2 && (oy === 'auto' || oy === 'scroll' || oy === 'overlay');
  };
  const pageScrolls = () => root.scrollHeight - root.clientHeight > 2 && getComputedStyle(document.body ?? root).overflowY !== 'hidden' && getComputedStyle(root).overflowY !== 'hidden';
  const pick = (): Element => {
    if (pageScrolls()) return root;
    let best: Element = root;
    let bestArea = 0;
    const all = document.body ? document.body.querySelectorAll('*') : [];
    const limit = Math.min(all.length, 20000);
    for (let i = 0; i < limit; i++) {
      const el = all[i];
      if (el.clientHeight < 100 || !scrollsY(el)) continue;
      const area = el.clientWidth * el.clientHeight;
      if (area > bestArea) {
        best = el;
        bestArea = area;
      }
    }
    return best;
  };
  let el = W.__bpScroller?.deref();
  if (!el || !el.isConnected || (el !== root && !scrollsY(el)) || (el === root && !pageScrolls())) {
    el = pick();
    W.__bpScroller = new WeakRef(el);
  }
  const target = el as HTMLElement;
  const client = target === root ? window.innerHeight : target.clientHeight;
  const setTop = (y: number) => (target === root ? window.scrollTo(0, y) : (target.scrollTop = y));
  if (mode === 'top') setTop(0);
  else if (mode === 'bottom') setTop(target.scrollHeight);
  else if (mode === 'step') setTop((target === root ? window.scrollY : target.scrollTop) + Math.round(client * 0.85));
  const top = target === root ? window.scrollY : target.scrollTop;
  // The id and class are the page's words: only a short, plain name goes into the result.
  const raw = target === root ? 'window' : `${target.tagName.toLowerCase()}${target.id ? `#${target.id}` : target.classList[0] ? `.${target.classList[0]}` : ''}`;
  const name = raw.replace(/[^\w#.-]/g, '').slice(0, 40);
  return { token: W.__bpReadToken, url: location.href, height: target.scrollHeight, top: Math.round(top), client, atBottom: top + client >= target.scrollHeight - 2, scroller: name };
}

/** This document's mark (see ScrollState.token), or '' when none was set. */
export function readToken(): string {
  return (window as unknown as { __bpReadToken?: string }).__bpReadToken ?? '';
}

/**
 * Every image of the page (and of same-origin frames): <img> by currentSrc, <picture>, <video poster>,
 * and the CSS background-image of visible elements at least `minSize` px on both sides.
 * Small <img>s are listed too, so the caller can count what it skips.
 */
export function collectImages(minSize: number): { token: string; url: string; images: RawImage[] } {
  const W = window as unknown as { __bpReadToken?: string };
  if (!W.__bpReadToken) W.__bpReadToken = `${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  const MAX_IMAGES = 5000;
  /** Elements whose computed style is read for a background image, at most (the costly part). */
  const MAX_STYLED = 20000;
  const images: RawImage[] = [];
  let styled = 0;
  const label = (el: Element) => (el.getAttribute('alt') || el.getAttribute('aria-label') || el.getAttribute('title') || '').trim();
  const linkOf = (el: Element) => (el.closest('a[href]') as HTMLAnchorElement | null)?.href || undefined;
  const visit = (doc: Document, dx: number, dy: number, depth: number) => {
    const view = doc.defaultView ?? window;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const box = (el: Element) => {
      const r = el.getBoundingClientRect();
      const left = r.left + dx;
      const top = r.top + dy;
      return { w: r.width, h: r.height, inView: r.width > 0 && r.height > 0 && left < vw && left + r.width > 0 && top < vh && top + r.height > 0 };
    };
    const add = (img: RawImage) => {
      if (images.length < MAX_IMAGES && img.url && !/^about:/i.test(img.url)) images.push(img);
    };
    // One pass in document order, so the ids follow the page from top to bottom.
    const all = doc.body ? doc.body.querySelectorAll('*') : [];
    for (let i = 0; i < all.length; i++) {
      const el = all[i];
      if (el.tagName === 'IMG') {
        const img = el as HTMLImageElement;
        const b = box(img);
        add({
          url: img.currentSrc || img.src,
          kind: img.parentElement?.tagName === 'PICTURE' ? 'picture' : 'img',
          w: b.w,
          h: b.h,
          ...(img.naturalWidth ? { nw: img.naturalWidth, nh: img.naturalHeight } : {}),
          alt: label(img) || undefined,
          link: linkOf(img),
          inView: b.inView,
        });
        continue;
      }
      if (el.tagName === 'VIDEO' && (el as HTMLVideoElement).poster) {
        const b = box(el);
        add({ url: (el as HTMLVideoElement).poster, kind: 'poster', w: b.w, h: b.h, alt: label(el) || undefined, link: linkOf(el), inView: b.inView });
      }
      if (styled >= MAX_STYLED) continue;
      const b = box(el);
      if (b.w < minSize || b.h < minSize) continue;
      styled++;
      const st = view.getComputedStyle(el);
      if (st.backgroundImage === 'none' || st.visibility === 'hidden' || st.display === 'none') continue;
      const re = /url\(\s*(['"]?)(.*?)\1\s*\)/g;
      for (let m = re.exec(st.backgroundImage); m; m = re.exec(st.backgroundImage)) {
        let url = m[2];
        try {
          url = new URL(url, doc.baseURI).href;
        } catch {
          continue;
        }
        add({ url, kind: 'background', w: b.w, h: b.h, alt: label(el) || undefined, link: linkOf(el), inView: b.inView });
      }
    }
    if (depth >= 3) return;
    doc.querySelectorAll('iframe,frame').forEach((f) => {
      let inner: Document | null = null;
      try {
        inner = (f as HTMLIFrameElement).contentDocument;
      } catch {
        inner = null;
      }
      if (!inner?.body) return;
      const r = f.getBoundingClientRect();
      visit(inner, dx + r.left, dy + r.top, depth + 1);
    });
  };
  visit(document, 0, 0, 0);
  return { token: W.__bpReadToken, url: location.href, images };
}
