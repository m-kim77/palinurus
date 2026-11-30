// Image translation: finds pictures on the page, sends the pieces that are on
// screen to a vision model, and draws the answers over the picture. Long
// webtoon strips are cut into pieces so only what you are looking at is read.
//
// Pixels come from the cheapest place that works: the page itself (same-origin
// images, blob:/data: URLs, canvases), a download by the service worker
// (cross-origin images; it sends the page as Referer), or a capture of the
// visible tab (images that refuse both).
import { t } from '../lib/i18n';
import type { ImageItem } from '../lib/translate/prompt';
import type { PortRequest, PortResponse } from '../lib/translate/protocol';
import { fitScale, inCore, mergeItems, planTiles, toImageSpace, type Region, type Tile } from '../lib/translate/tiles';
import { type Bridge, ContextGone } from './bridge';
import { Overlay } from './overlay';

type Method = 'data' | 'url' | 'capture';
type TileState = 'new' | 'working' | 'done' | 'failed';

interface Tracked {
  el: HTMLImageElement | HTMLCanvasElement;
  src: string;
  imageId: string;
  tiles: Tile[];
  state: TileState[];
  items: ImageItem[];
  method?: Method;
  /** Capture mode: parts of the image already read, in image fractions. */
  captured: Region[];
  capturing: boolean;
  visible: boolean;
  /** Right-click "translate this image": read every piece, not only those on screen. */
  all: boolean;
  shown: boolean;
  error?: string;
  working: number;
}

export interface ImageOptions {
  target: string;
  minSize: number;
  maxSide: number;
}

const MAX_INFLIGHT = 2;
const MARGIN = 250; // px around the viewport that counts as "on screen"

class SwitchMethod extends Error {}

type ReqBody = Omit<Extract<PortRequest, { kind: 'image' }>, 'id'> | Omit<Extract<PortRequest, { kind: 'capture' }>, 'id'>;

function srcOf(el: HTMLImageElement | HTMLCanvasElement): string {
  return el instanceof HTMLImageElement ? el.currentSrc || el.src : 'canvas';
}

function naturalSize(el: HTMLImageElement | HTMLCanvasElement): [number, number] {
  return el instanceof HTMLImageElement ? [el.naturalWidth, el.naturalHeight] : [el.width, el.height];
}

const regionKey = (r: Region) => [r.x0, r.y0, r.x1, r.y1].map((n) => n.toFixed(4)).join(',');
const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));

/** Cuts a region out of an image element in the page; throws SecurityError for cross-origin pixels. */
function extract(el: HTMLImageElement | HTMLCanvasElement, r: Region, maxSide: number): string {
  const [nw, nh] = naturalSize(el);
  if (!nw || !nh) throw new Error('image not loaded');
  const sx = r.x0 * nw;
  const sy = r.y0 * nh;
  const sw = (r.x1 - r.x0) * nw;
  const sh = (r.y1 - r.y0) * nh;
  const s = fitScale(sw, sh, maxSide);
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(sw * s));
  c.height = Math.max(1, Math.round(sh * s));
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(el, sx, sy, sw, sh, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.9);
}

export class ImageTranslator {
  on = false;
  error?: string;
  private opts: ImageOptions = { target: 'ko', minSize: 150, maxSide: 1280 };
  private tracked = new Map<Element, Tracked>();
  private overlay?: Overlay;
  private io?: IntersectionObserver;
  private mo?: MutationObserver;
  private timer?: ReturnType<typeof setInterval>;
  private scanTimer?: ReturnType<typeof setTimeout>;
  private inflight = 0;
  private ctrl = new AbortController();
  private onImageLoad = (event: Event) => {
    const el = event.target;
    if (!(el instanceof HTMLImageElement)) return;
    const tr = this.tracked.get(el);
    if (tr) {
      this.untrack(el);
      if (tr.all) this.track(el, true).all = true;
    }
    if (this.on) this.queueScan();
    this.pump();
  };

  constructor(
    private bridge: Bridge,
    private changed: () => void,
    private gone: () => void,
  ) {}

  get options() {
    return this.opts;
  }

  private ensureRunning() {
    if (this.io) return;
    this.ctrl = new AbortController();
    this.overlay = new Overlay(() => this.opts.target);
    this.io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const tr = this.tracked.get(e.target);
          if (tr) tr.visible = e.isIntersecting;
        }
        this.pump();
      },
      { rootMargin: `${MARGIN}px` },
    );
    this.mo = new MutationObserver((recs) => {
      for (const r of recs) {
        if (r.type === 'attributes') {
          const tr = this.tracked.get(r.target as Element);
          // Readers often reuse one <img> and swap its src for the next page.
          if (tr && srcOf(tr.el) !== tr.src) this.untrack(tr.el);
          if (this.on) this.queueScan();
        } else if (this.on && [...r.addedNodes].some((n) => n.nodeType === Node.ELEMENT_NODE)) this.queueScan();
      }
    });
    this.mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'srcset'] });
    document.addEventListener('load', this.onImageLoad, true);
    // Lazy images finish loading, layouts shift: look again now and then.
    this.timer = setInterval(() => {
      if (this.on) this.scan();
      this.overlay?.positionAll();
      this.pump();
    }, 1500);
  }

  private teardown() {
    this.ctrl.abort();
    this.io?.disconnect();
    this.mo?.disconnect();
    document.removeEventListener('load', this.onImageLoad, true);
    clearInterval(this.timer);
    clearTimeout(this.scanTimer);
    this.overlay?.destroy();
    this.io = this.mo = this.overlay = undefined;
    this.tracked.clear();
    this.inflight = 0;
  }

  start(opts: ImageOptions) {
    if (this.on && opts.target !== this.opts.target) this.stop();
    this.opts = opts;
    this.on = true;
    this.error = undefined;
    this.ensureRunning();
    this.scan();
    this.changed();
  }

  stop() {
    this.on = false;
    this.error = undefined;
    this.teardown();
    this.changed();
  }

  /** Right-click → translate just this image (works with image translation off). */
  translateOne(srcUrl: string | undefined, opts: ImageOptions) {
    if (opts.target !== this.opts.target && this.tracked.size) {
      const wasOn = this.on;
      this.teardown();
      this.on = wasOn;
    }
    this.opts = opts;
    this.ensureRunning();
    const candidates = [...document.querySelectorAll('img')].filter((i) => srcUrl && (i.currentSrc === srcUrl || i.src === srcUrl));
    // The largest match: thumbnails may share the URL.
    const el = candidates.sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
    if (!el) {
      this.error = t('이미지를 찾지 못했습니다.', 'Could not find the image.');
      this.changed();
      return;
    }
    const tr = this.track(el, true);
    tr.all = true;
    tr.visible = true;
    if (tr.state.includes('failed')) tr.state = tr.state.map((s) => (s === 'failed' ? 'new' : s));
    this.render(tr);
    this.pump();
    this.changed();
  }

  stats() {
    let done = 0;
    let working = 0;
    let failed = 0;
    for (const tr of this.tracked.values()) {
      if (tr.working) working++;
      else if (tr.error) failed++;
      else if (tr.state.every((s) => s === 'done') || (tr.method === 'capture' && tr.captured.length)) done++;
    }
    return { on: this.on, found: this.tracked.size, done, working, failed };
  }

  retry() {
    this.error = undefined;
    for (const tr of this.tracked.values()) {
      tr.error = undefined;
      tr.state = tr.state.map((s) => (s === 'failed' ? 'new' : s));
      this.render(tr);
    }
    this.pump();
    this.changed();
  }

  // ---------- finding images ----------

  private queueScan() {
    if (!this.scanTimer) this.scanTimer = setTimeout(() => ((this.scanTimer = undefined), this.scan()), 300);
  }

  private eligible(el: HTMLImageElement | HTMLCanvasElement): boolean {
    if (el.closest('bp-root,bp-pop')) return false;
    const r = el.getBoundingClientRect();
    const min = this.opts.minSize;
    if (r.width < min || r.height < min) return false;
    const [nw, nh] = naturalSize(el);
    if (el instanceof HTMLImageElement) {
      if (!el.complete || !nw) {
        el.addEventListener('load', () => this.queueScan(), { once: true });
        return false;
      }
      if (/\.svg(\?|#|$)/i.test(el.currentSrc || el.src)) return false;
    }
    return nw >= 64 && nh >= 64;
  }

  private scan() {
    if (!this.on) return;
    for (const el of document.querySelectorAll<HTMLImageElement | HTMLCanvasElement>('img, canvas')) {
      if (this.tracked.has(el)) continue;
      if (this.eligible(el)) this.track(el, false);
    }
    this.changed();
  }

  private track(el: HTMLImageElement | HTMLCanvasElement, force: boolean): Tracked {
    const existing = this.tracked.get(el);
    if (existing && existing.src === srcOf(el)) return existing;
    if (existing) this.untrack(el);
    const [nw, nh] = naturalSize(el);
    const tiles = planTiles(nw, nh);
    const tr: Tracked = {
      el,
      src: srcOf(el),
      imageId: crypto.getRandomValues(new Uint32Array(4)).join('-'),
      tiles,
      state: tiles.map(() => 'new'),
      items: [],
      captured: [],
      capturing: false,
      visible: force,
      all: false,
      shown: true,
      working: 0,
    };
    this.tracked.set(el, tr);
    this.io?.observe(el);
    return tr;
  }

  private untrack(el: Element) {
    this.io?.unobserve(el);
    this.overlay?.remove(this.tracked.get(el) ?? el);
    this.tracked.delete(el);
  }

  // ---------- choosing work ----------

  /** Viewport rect of a region of the image. */
  private regionRect(tr: Tracked, r: Region) {
    const b = tr.el.getBoundingClientRect();
    return { left: b.left + r.x0 * b.width, right: b.left + r.x1 * b.width, top: b.top + r.y0 * b.height, bottom: b.top + r.y1 * b.height };
  }

  private onScreen(rect: { left: number; right: number; top: number; bottom: number }) {
    return rect.bottom > -MARGIN && rect.top < innerHeight + MARGIN && rect.right > -MARGIN && rect.left < innerWidth + MARGIN;
  }

  /** The visible part of the image in image fractions, or null when too little of it shows. */
  private visibleRegion(tr: Tracked): Region | null {
    const b = tr.el.getBoundingClientRect();
    if (b.width < 2 || b.height < 2) return null;
    const x0 = Math.max(0, -b.left) / b.width;
    const y0 = Math.max(0, -b.top) / b.height;
    const x1 = Math.min(b.width, innerWidth - b.left) / b.width;
    const y1 = Math.min(b.height, innerHeight - b.top) / b.height;
    if (x1 - x0 <= 0 || y1 - y0 <= 0 || (x1 - x0) * b.width < 80 || (y1 - y0) * b.height < 80) return null;
    return { x0, y0, x1, y1 };
  }

  /** True when most of region was already captured. */
  private covered(tr: Tracked, r: Region): boolean {
    const area = (r.x1 - r.x0) * (r.y1 - r.y0);
    let got = 0;
    for (const c of tr.captured) {
      const ix = Math.max(0, Math.min(r.x1, c.x1) - Math.max(r.x0, c.x0));
      const iy = Math.max(0, Math.min(r.y1, c.y1) - Math.max(r.y0, c.y0));
      got = Math.max(got, ix * iy);
    }
    return got / area > 0.8;
  }

  private pump() {
    if (!this.io || this.inflight >= MAX_INFLIGHT) return;
    const cy = innerHeight / 2;
    let best: { tr: Tracked; tile: number; dist: number } | undefined;
    for (const tr of this.tracked.values()) {
      if (!tr.visible && !tr.all) continue;
      if (!tr.el.isConnected) {
        this.untrack(tr.el);
        continue;
      }
      if (tr.method === 'capture') {
        if (tr.capturing) continue;
        const r = this.visibleRegion(tr);
        if (!r || this.covered(tr, r)) continue;
        const rect = this.regionRect(tr, r);
        const dist = Math.abs((rect.top + rect.bottom) / 2 - cy);
        if (!best || dist < best.dist) best = { tr, tile: -1, dist };
        continue;
      }
      tr.tiles.forEach((tile, i) => {
        if (tr.state[i] !== 'new') return;
        const rect = this.regionRect(tr, tile);
        if (!tr.all && !this.onScreen(rect)) return;
        const dist = Math.abs((rect.top + rect.bottom) / 2 - cy);
        if (!best || dist < best.dist) best = { tr, tile: i, dist };
      });
    }
    if (!best) return;
    const { tr, tile } = best;
    this.inflight++;
    tr.working++;
    if (tile >= 0) tr.state[tile] = 'working';
    this.render(tr);
    const job = tile >= 0 ? this.runTile(tr, tile) : this.runCapture(tr);
    // teardown() resets the count; a job of an earlier run that ends later must not lower the new run's.
    const run = this.ctrl;
    job.finally(() => {
      if (run !== this.ctrl) return;
      this.inflight--;
      tr.working--;
      this.render(tr);
      this.changed();
      this.pump();
    });
    this.pump();
  }

  // ---------- doing work ----------

  private async request(body: ReqBody): Promise<Extract<PortResponse, { ok: true }>> {
    const res = await this.bridge.request(body as never, this.ctrl.signal);
    if (!res.ok) {
      if (res.fetchFailed) throw new SwitchMethod(res.error);
      throw new Error(res.error);
    }
    return res;
  }

  private async runTile(tr: Tracked, i: number) {
    const tile = tr.tiles[i];
    const target = this.opts.target;
    const cacheable = /^https?:/i.test(tr.src);
    const cacheKey = cacheable ? `${tr.src}|${regionKey(tile)}` : undefined;
    try {
      let res: Extract<PortResponse, { ok: true }> | undefined;
      if (!tr.method || tr.method === 'data') {
        let dataUrl: string | undefined;
        try {
          dataUrl = extract(tr.el, tile, this.opts.maxSide);
          tr.method = 'data';
        } catch (e) {
          if ((e as Error).name !== 'SecurityError') throw e;
          tr.method = cacheable ? 'url' : 'capture';
        }
        if (dataUrl) res = await this.request({ kind: 'image', source: { type: 'data', dataUrl }, region: tile, target, cacheKey });
      }
      if (!res && tr.method === 'url') {
        try {
          res = await this.request({
            kind: 'image',
            source: { type: 'url', url: tr.src, pageUrl: location.href, size: naturalSize(tr.el), imageId: tr.imageId },
            region: tile,
            target,
            cacheKey,
          });
        } catch (e) {
          if (!(e instanceof SwitchMethod)) throw e;
          tr.method = 'capture';
        }
      }
      if (!res) {
        // Fall through to screen captures; this tile is handled by those.
        tr.state[i] = 'new';
        return;
      }
      if (this.tracked.get(tr.el) !== tr) return;
      const items = inCore(toImageSpace(res.items ?? [], tile), tile.core);
      tr.items = mergeItems(tr.items, items);
      tr.state[i] = 'done';
      tr.error = undefined;
      this.error = undefined;
    } catch (e) {
      if (this.tracked.get(tr.el) !== tr) return;
      if (e instanceof ContextGone) return this.gone();
      tr.state[i] = 'failed';
      tr.error = (e as Error).message;
      this.error = tr.error;
    }
  }

  private async runCapture(tr: Tracked) {
    tr.capturing = true;
    try {
      const region = this.visibleRegion(tr);
      if (!region) return;
      const rect = this.regionRect(tr, region);
      // Our own translations must not end up in the screenshot.
      this.overlay?.setHidden(true);
      await nextFrame();
      await nextFrame();
      let cap: Extract<PortResponse, { ok: true }>;
      try {
        cap = await this.request({
          kind: 'capture',
          rect: { x: Math.max(0, rect.left), y: Math.max(0, rect.top), width: Math.min(innerWidth, rect.right) - Math.max(0, rect.left), height: Math.min(innerHeight, rect.bottom) - Math.max(0, rect.top) },
          viewportWidth: innerWidth,
        });
      } finally {
        this.overlay?.setHidden(false);
      }
      tr.captured.push(region);
      const res = await this.request({ kind: 'image', source: { type: 'data', dataUrl: cap.dataUrl! }, region, target: this.opts.target });
      if (this.ctrl.signal.aborted) return;
      tr.items = mergeItems(tr.items, toImageSpace(res.items ?? [], region));
      tr.error = undefined;
      this.error = undefined;
    } catch (e) {
      if (this.ctrl.signal.aborted) return;
      if (e instanceof ContextGone) return this.gone();
      tr.error = (e as Error).message;
      this.error = tr.error;
      // Don't retry the same failing capture in a loop; scrolling to a new part will.
      const r = this.visibleRegion(tr);
      if (r) tr.captured.push(r);
    } finally {
      tr.capturing = false;
    }
  }

  private render(tr: Tracked) {
    if (!this.overlay || this.tracked.get(tr.el) !== tr) return;
    const total = tr.method === 'capture' ? Math.max(1, tr.captured.length + (tr.capturing ? 1 : 0)) : tr.tiles.length;
    const done = tr.method === 'capture' ? tr.captured.length : tr.state.filter((s) => s === 'done').length;
    // Nothing to draw yet for an image we haven't started on.
    if (!tr.working && !done && !tr.error && !tr.items.length) return;
    this.overlay.render(tr, tr.el, { items: tr.items, total, done, working: tr.working, error: tr.error, shown: tr.shown }, () => {
      if (tr.error) {
        tr.error = undefined;
        tr.state = tr.state.map((s) => (s === 'failed' ? 'new' : s));
        if (tr.method === 'capture') tr.captured = [];
        this.pump();
      } else tr.shown = !tr.shown;
      this.render(tr);
      this.changed();
    });
  }
}
