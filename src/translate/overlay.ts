// Draws image translations on top of the page: one layer per image, kept on
// the image as the page scrolls or resizes, with each text box sized to fit.
// Everything lives in one shadow root so page CSS can't touch it, and the
// layer never takes clicks (comic readers turn pages on click), except the
// small status badge.
import { t } from '../lib/i18n';
import type { ImageItem } from '../lib/translate/prompt';

const CSS = `
:host { all: initial; }
.layer { position: absolute; left: 0; top: 0; overflow: hidden; pointer-events: none; }
.inner { position: absolute; }
.it {
  position: absolute; box-sizing: border-box; display: flex; align-items: center; justify-content: center;
  text-align: center; overflow: hidden; padding: 0.12em 0.2em; border-radius: 0.45em;
  line-height: 1.18; font-weight: 600; word-break: keep-all; overflow-wrap: anywhere; white-space: pre-line;
  transition: opacity 0.12s;
}
.it.v { writing-mode: vertical-rl; }
.it.round { border-radius: 50%; }
.it.peek { opacity: 0.06; }
.inner.hidden .it { display: none; }
.badge {
  position: absolute; top: 6px; right: 6px; pointer-events: auto; cursor: pointer;
  font: 600 11px/1.2 -apple-system, BlinkMacSystemFont, 'Apple SD Gothic Neo', 'Segoe UI', sans-serif;
  color: #fff; background: rgba(20, 22, 26, 0.72); border: 1px solid rgba(255, 255, 255, 0.25);
  border-radius: 10px; padding: 3px 8px; display: flex; gap: 5px; align-items: center; white-space: nowrap;
}
.badge:hover { background: rgba(255, 90, 31, 0.92); }
.badge.err { background: rgba(200, 30, 30, 0.85); }
.badge.fade { opacity: 0; transition: opacity 0.6s 2.5s; }
.spin { width: 9px; height: 9px; border: 2px solid rgba(255,255,255,.35); border-top-color: #fff; border-radius: 50%; animation: s .8s linear infinite; }
@keyframes s { to { transform: rotate(360deg); } }
`;

const FONTS: Record<string, string> = {
  ko: "'Apple SD Gothic Neo', 'Malgun Gothic', 'Noto Sans KR', sans-serif",
  ja: "'Hiragino Sans', 'Hiragino Kaku Gothic ProN', 'Yu Gothic', 'Noto Sans JP', sans-serif",
  zh: "'PingFang SC', 'PingFang TC', 'Microsoft YaHei', 'Noto Sans SC', sans-serif",
};

export interface LayerState {
  items: ImageItem[];
  total: number;
  done: number;
  working: number;
  error?: string;
  shown: boolean;
}

interface Layer {
  el: Element;
  outer: HTMLDivElement;
  inner: HTMLDivElement;
  badge: HTMLButtonElement;
  itemEls: HTMLDivElement[];
  fittedWidth: number;
  signature: string;
}

/** Where an <img> actually paints its picture inside its box (object-fit). */
export function contentBox(el: Element, rect: DOMRect): { x: number; y: number; w: number; h: number } {
  const full = { x: 0, y: 0, w: rect.width, h: rect.height };
  if (!(el instanceof HTMLImageElement) || !el.naturalWidth || !el.naturalHeight) return full;
  const fit = getComputedStyle(el).objectFit;
  if (fit === 'fill' || !fit) return full;
  const ir = el.naturalWidth / el.naturalHeight;
  const br = rect.width / Math.max(1, rect.height);
  let w = rect.width;
  let h = rect.height;
  if (fit === 'contain' || fit === 'scale-down') {
    if (ir > br) h = w / ir;
    else w = h * ir;
    if (fit === 'scale-down' && el.naturalWidth < w) [w, h] = [el.naturalWidth, el.naturalHeight];
  } else if (fit === 'cover') {
    if (ir > br) w = h * ir;
    else h = w / ir;
  } else if (fit === 'none') [w, h] = [el.naturalWidth, el.naturalHeight];
  return { x: (rect.width - w) / 2, y: (rect.height - h) / 2, w, h };
}

export class Overlay {
  private host: HTMLElement;
  private root: ShadowRoot;
  private layers = new Map<object, Layer>();
  private raf = 0;
  private lastMouse?: { x: number; y: number };

  constructor(private target: () => string) {
    this.host = document.createElement('bp-root');
    this.host.style.cssText = 'position:absolute;top:0;left:0;width:0;height:0;z-index:2147483646;pointer-events:none;display:block;';
    this.root = this.host.attachShadow({ mode: 'open' });
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(CSS);
      this.root.adoptedStyleSheets = [sheet];
    } catch {
      const s = document.createElement('style');
      s.textContent = CSS;
      this.root.appendChild(s);
    }
    document.documentElement.appendChild(this.host);
    addEventListener('scroll', this.schedule, { capture: true, passive: true });
    addEventListener('resize', this.schedule, { passive: true });
    addEventListener('mousemove', this.onMouse, { passive: true });
  }

  private schedule = () => {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.positionAll();
    });
  };

  private onMouse = (e: MouseEvent) => {
    this.lastMouse = { x: e.clientX, y: e.clientY };
    this.schedule();
  };

  get count() {
    return this.layers.size;
  }

  /** Hides everything for a screen capture (so we don't read our own translations back). */
  setHidden(hidden: boolean) {
    this.host.style.visibility = hidden ? 'hidden' : '';
  }

  render(key: object, el: Element, s: LayerState, onBadge: () => void) {
    if (!this.host.isConnected) document.documentElement.appendChild(this.host);
    let L = this.layers.get(key);
    if (!L) {
      const outer = document.createElement('div');
      outer.className = 'layer';
      const inner = document.createElement('div');
      inner.className = 'inner';
      const badge = document.createElement('button');
      badge.className = 'badge';
      badge.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        onBadge();
      });
      outer.append(inner, badge);
      this.root.appendChild(outer);
      L = { el, outer, inner, badge, itemEls: [], fittedWidth: 0, signature: '' };
      this.layers.set(key, L);
    }
    L.el = el;
    const signature = s.items.map((i) => `${i.box.join(',')}|${i.tr}`).join('\n');
    if (signature !== L.signature) {
      L.signature = signature;
      L.inner.replaceChildren();
      const lang = this.target();
      const family = FONTS[lang.split('-')[0]] ?? "system-ui, -apple-system, 'Segoe UI', sans-serif";
      L.itemEls = s.items.map((it) => {
        const d = document.createElement('div');
        d.className = 'it';
        const [x0, y0, x1, y1] = it.box;
        Object.assign(d.style, {
          left: `${x0 * 100}%`,
          top: `${y0 * 100}%`,
          width: `${(x1 - x0) * 100}%`,
          height: `${(y1 - y0) * 100}%`,
          background: it.bg ?? '#ffffff',
          color: it.fg ?? '#111111',
          fontFamily: family,
        });
        if (/^(ja|zh-TW)/.test(lang) && y1 - y0 > (x1 - x0) * 1.6) d.classList.add('v');
        if (it.round) d.classList.add('round');
        d.textContent = it.tr;
        d.title = it.text;
        d.dataset.box = it.box.join(',');
        L!.inner.appendChild(d);
        return d;
      });
      L.fittedWidth = 0;
    }
    // Hidden boxes measure as zero; fit them again once they are shown.
    if (s.shown && L.inner.classList.contains('hidden')) L.fittedWidth = 0;
    L.inner.classList.toggle('hidden', !s.shown);
    this.renderBadge(L, s);
    this.position(L);
  }

  private renderBadge(L: Layer, s: LayerState) {
    const b = L.badge;
    b.className = 'badge';
    b.replaceChildren();
    if (s.working > 0 || (s.done < s.total && !s.error)) {
      const sp = document.createElement('span');
      sp.className = 'spin';
      b.append(sp, document.createTextNode(s.total > 1 ? t(`번역 중 ${s.done}/${s.total}`, `Translating ${s.done}/${s.total}`) : t('번역 중', 'Translating')));
      b.title = '';
    } else if (s.error) {
      b.classList.add('err');
      b.textContent = t('⚠ 다시 시도', '⚠ Retry');
      b.title = s.error;
    } else if (!s.items.length) {
      b.textContent = t('글자 없음', 'No text');
      b.title = '';
      b.classList.add('fade');
    } else {
      b.textContent = s.shown ? t('번역 ✓', 'Translated ✓') : t('원문', 'Original');
      b.title = s.shown ? t('누르면 원문을 봅니다 (말풍선 위에 마우스를 올려도 보입니다)', 'Click to see the original (or hover a bubble)') : t('누르면 번역을 다시 봅니다', 'Click to show the translation');
    }
  }

  private position(L: Layer) {
    if (!L.el.isConnected) {
      L.outer.style.display = 'none';
      return;
    }
    const r = L.el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) {
      L.outer.style.display = 'none';
      return;
    }
    const origin = this.host.getBoundingClientRect();
    const c = contentBox(L.el, r);
    Object.assign(L.outer.style, {
      display: '',
      transform: `translate(${r.left - origin.left}px, ${r.top - origin.top}px)`,
      width: `${r.width}px`,
      height: `${r.height}px`,
    });
    Object.assign(L.inner.style, { left: `${c.x}px`, top: `${c.y}px`, width: `${c.w}px`, height: `${c.h}px` });
    if (!L.inner.classList.contains('hidden') && Math.abs(c.w - L.fittedWidth) > Math.max(2, c.w * 0.02)) {
      L.fittedWidth = c.w;
      this.fitAll(L, c.w, c.h);
    }
    if (this.lastMouse) {
      const { x, y } = this.lastMouse;
      for (const d of L.itemEls) {
        const b = d.getBoundingClientRect();
        d.classList.toggle('peek', x >= b.left && x <= b.right && y >= b.top && y <= b.bottom);
      }
    }
  }

  positionAll() {
    for (const L of this.layers.values()) this.position(L);
  }

  /** Largest font that fits each box; boxes too small for even small text grow around their centre. */
  private fitAll(L: Layer, w: number, h: number) {
    for (const d of L.itemEls) {
      const [x0, y0, x1, y1] = (d.dataset.box ?? '0,0,1,1').split(',').map(Number);
      let bw = (x1 - x0) * w;
      let bh = (y1 - y0) * h;
      const cx = ((x0 + x1) / 2) * w;
      const cy = ((y0 + y1) / 2) * h;
      const round = d.classList.contains('round');
      const place = () => {
        const left = Math.max(0, Math.min(w - bw, cx - bw / 2));
        const top = Math.max(0, Math.min(h - bh, cy - bh / 2));
        Object.assign(d.style, { left: `${(left / w) * 100}%`, top: `${(top / h) * 100}%`, width: `${(bw / w) * 100}%`, height: `${(bh / h) * 100}%` });
        // Text in an ellipse goes in the rectangle inside it (1/√2 of each side).
        if (round) d.style.padding = `${bh * 0.146}px ${bw * 0.146}px`;
      };
      const fits = (px: number) => {
        d.style.fontSize = `${px}px`;
        return d.scrollHeight <= d.clientHeight + 1 && d.scrollWidth <= d.clientWidth + 1;
      };
      const min = 8;
      place();
      for (let grow = 0; grow < 6 && !fits(min); grow++) {
        if (bw < Math.min(w, (x1 - x0) * w * 2.2)) bw = Math.min(w, bw * 1.25);
        else bh = Math.min(h, bh * 1.2);
        place();
      }
      let lo = min;
      let hi = Math.max(min, Math.min(48, bh * 0.8));
      while (hi - lo > 0.5) {
        const mid = (lo + hi) / 2;
        if (fits(mid)) lo = mid;
        else hi = mid;
      }
      d.style.fontSize = `${Math.floor(lo * 2) / 2}px`;
    }
  }

  remove(key: object) {
    this.layers.get(key)?.outer.remove();
    this.layers.delete(key);
  }

  destroy() {
    removeEventListener('scroll', this.schedule, { capture: true });
    removeEventListener('resize', this.schedule);
    removeEventListener('mousemove', this.onMouse);
    cancelAnimationFrame(this.raf);
    this.layers.clear();
    this.host.remove();
  }
}
