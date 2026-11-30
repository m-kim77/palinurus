// Page text translation. Text is grouped into paragraphs (the nearest
// block-level ancestor of each text node); only paragraphs near the screen are
// sent, a few at a time in document order, so long pages start showing
// translations at once and the rest follows as you scroll. Pages that change
// (infinite scroll, SPAs) are followed with a MutationObserver.
import { looksLikeTarget } from '../lib/translate/languages';
import { markSegments, unmarkSegments } from '../lib/translate/prompt';
import type { TranslateEngine, TranslateMode } from '../lib/settings-store';
import { type Bridge, ContextGone } from './bridge';
import { chromeTranslate } from './chrome-ai';

export const TR_TAG = 'bp-tr';

const SKIP_SELECTOR = [
  'script',
  'style',
  'noscript',
  'template',
  'code',
  'pre',
  'kbd',
  'samp',
  'var',
  'textarea',
  'input',
  'select',
  'option',
  'svg',
  'math',
  'canvas',
  'iframe',
  'object',
  'embed',
  'video',
  'audio',
  '[contenteditable=""]',
  '[contenteditable="true"]',
  '[contenteditable="plaintext-only"]',
  '[translate="no"]',
  '.notranslate',
  TR_TAG,
  'bp-root',
  'bp-pop',
].join(',');

const BLOCK_TAGS = /^(H[1-6]|P|BLOCKQUOTE|DD|DT|FIGCAPTION|CAPTION|ARTICLE|SECTION)$/;
const MAX_BATCH_ITEMS = 16;
const MAX_BATCH_CHARS = 1200;
/** The first batches are small so something shows within seconds even on a slow local model. */
const FIRST_BATCH_CHARS = 400;
const MAX_INFLIGHT = 2;

interface Unit {
  el: Element;
  nodes: Text[];
  /** Node values when the paragraph was collected: to notice page edits, and to restore. */
  originals: string[];
  source: string;
  order: number;
  state: 'new' | 'sending' | 'done' | 'same' | 'failed';
  tries: number;
  inline: boolean;
  visible: boolean;
  tr?: string;
  trEl?: HTMLElement;
  replaced?: boolean;
}

export interface TextOptions {
  target: string;
  mode: TranslateMode;
  engine: TranslateEngine;
}

const collapse = (s: string) => s.replace(/\s+/g, ' ');
const norm = (s: string) => collapse(s).trim().toLowerCase();
const stripTags = (s: string) => s.replace(/<\/?t\d+>/g, '');
const RTL = /^(ar|he|fa|ur)\b/;

export class TextTranslator {
  on = false;
  error?: string;
  private opts: TextOptions = { target: 'ko', mode: 'dual', engine: 'llm' };
  private units = new Map<Element, Unit>();
  private nodeUnit = new WeakMap<Text, Unit>();
  /** Values this script wrote into text nodes (translation-only mode), so our own edits aren't taken for page changes. */
  private written = new WeakMap<Text, string>();
  private display = new WeakMap<Element, string>();
  private skip = new WeakMap<Element, boolean>();
  private io?: IntersectionObserver;
  private mo?: MutationObserver;
  private sweepTimer?: ReturnType<typeof setInterval>;
  private scanRoots: Node[] = [];
  private scanTimer?: ReturnType<typeof setTimeout>;
  private inflight = 0;
  private batches = 0;
  private order = 0;
  private ctrl = new AbortController();
  private errors = 0;
  private pausedUntil = 0;

  constructor(
    private bridge: Bridge,
    private changed: () => void,
    private gone: () => void,
  ) {}

  get options() {
    return this.opts;
  }

  start(opts: TextOptions) {
    if (this.on) {
      if (opts.target === this.opts.target && opts.mode === this.opts.mode && opts.engine === this.opts.engine) return;
      this.stop();
    }
    this.opts = opts;
    this.on = true;
    this.error = undefined;
    this.errors = 0;
    this.pausedUntil = 0;
    this.ctrl = new AbortController();
    this.batches = 0;
    this.io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const u = this.units.get(e.target);
          if (u) u.visible = e.isIntersecting;
        }
        this.pump();
      },
      // Start a little before paragraphs scroll into view.
      { rootMargin: '400px 0px 900px 0px' },
    );
    this.mo = new MutationObserver((recs) => this.onMutations(recs));
    this.mo.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    this.queueScan(document.body ?? document.documentElement);
    this.sweepTimer = setInterval(() => this.sweep(), 2000);
    this.changed();
  }

  stop() {
    if (!this.on) return;
    this.on = false;
    this.ctrl.abort();
    this.io?.disconnect();
    this.mo?.disconnect();
    clearInterval(this.sweepTimer);
    clearTimeout(this.scanTimer);
    this.scanTimer = undefined;
    this.scanRoots = [];
    for (const u of this.units.values()) this.restore(u);
    this.units.clear();
    this.inflight = 0;
    this.error = undefined;
    this.changed();
  }

  stats() {
    let done = 0;
    let pending = 0;
    let failed = 0;
    for (const u of this.units.values()) {
      if (u.state === 'done' || u.state === 'same') done++;
      else if (u.state === 'failed') failed++;
      else pending++;
    }
    return { on: this.on, found: this.units.size, done, pending, failed };
  }

  /** Re-sends paragraphs that failed (after the model came back, say). */
  retry() {
    this.errors = 0;
    this.pausedUntil = 0;
    this.error = undefined;
    for (const u of this.units.values()) if (u.state === 'failed') (u.state = 'new'), (u.tries = 0);
    this.pump();
    this.changed();
  }

  // ---------- finding paragraphs ----------

  private displayOf(el: Element): string {
    let d = this.display.get(el);
    if (d === undefined) {
      d = getComputedStyle(el).display;
      this.display.set(el, d);
    }
    return d;
  }

  private skipped(el: Element): boolean {
    let s = this.skip.get(el);
    if (s === undefined) {
      s = !!el.closest(SKIP_SELECTOR);
      this.skip.set(el, s);
    }
    return s;
  }

  /** The nearest ancestor that is not inline: the paragraph a text node belongs to. */
  private blockOf(el: Element): Element {
    let cur = el;
    while (cur.parentElement && cur !== document.body) {
      const d = this.displayOf(cur);
      if (!(d === 'inline' || d === 'contents' || d.startsWith('ruby'))) return cur;
      cur = cur.parentElement;
    }
    return cur;
  }

  private isInline(el: Element, text: string): boolean {
    if (/^H[1-6]$/.test(el.tagName)) return false;
    if (BLOCK_TAGS.test(el.tagName) && text.length > 24) return false;
    if (this.displayOf(el).startsWith('inline')) return true; // buttons, chips, badges
    if (/^(BUTTON|A|LABEL|TH|TD|SUMMARY|LI)$/.test(el.tagName)) return text.length <= 40 && !/[.!?。！？]\s*$/.test(text);
    return text.length <= 24 && !/[.!?。！？]/.test(text);
  }

  private queueScan(root: Node | null) {
    if (!root || !this.on) return;
    this.scanRoots.push(root);
    if (!this.scanTimer) this.scanTimer = setTimeout(() => this.runScan(), 60);
  }

  /** Collects new text in slices so a huge page never freezes. */
  private runScan() {
    this.scanTimer = undefined;
    if (!this.on) return;
    const roots = this.scanRoots.splice(0);
    const texts: Text[] = [];
    for (const root of roots) {
      if (!root.isConnected) continue;
      if (root.nodeType === Node.TEXT_NODE) {
        texts.push(root as Text);
        continue;
      }
      const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n; n = w.nextNode()) texts.push(n as Text);
    }
    let i = 0;
    const step = () => {
      if (!this.on) return;
      const deadline = performance.now() + 12;
      const groups = new Map<Element, Text[]>();
      const stale = new Set<Unit>();
      for (; i < texts.length && performance.now() < deadline; i++) {
        const n = texts[i];
        const v = n.nodeValue;
        if (!v || !/\p{L}/u.test(v) || !n.isConnected) continue;
        if (this.nodeUnit.has(n) && this.units.has(this.nodeUnit.get(n)!.el)) continue;
        const p = n.parentElement;
        if (!p || this.skipped(p)) continue;
        const block = this.blockOf(p);
        const existing = this.units.get(block);
        if (existing) {
          // New text inside a paragraph we already handled: redo the paragraph.
          stale.add(existing);
          continue;
        }
        let g = groups.get(block);
        if (!g) groups.set(block, (g = []));
        g.push(n);
      }
      for (const u of stale) this.reset(u);
      for (const [el, nodes] of groups) this.addUnit(el, nodes);
      if (i < texts.length) setTimeout(step, 0);
      this.changed();
    };
    step();
  }

  private addUnit(el: Element, nodes: Text[]) {
    if (nodes.length > 1) nodes.sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    const originals = nodes.map((n) => n.nodeValue ?? '');
    const source = collapse(originals.join('')).trim();
    if (source.length < 2 || !/\p{L}/u.test(source)) return;
    if (looksLikeTarget(source, this.opts.target)) return;
    if (/^(https?:\/\/|www\.)\S+$/i.test(source) || /^\S+@\S+\.\S+$/.test(source)) return;
    const u: Unit = { el, nodes, originals, source, order: this.order++, state: 'new', tries: 0, inline: this.isInline(el, source), visible: false };
    this.units.set(el, u);
    for (const n of nodes) this.nodeUnit.set(n, u);
    this.io?.observe(el);
  }

  // ---------- sending ----------

  private pump() {
    if (!this.on || this.inflight >= MAX_INFLIGHT || Date.now() < this.pausedUntil) return;
    const ready = [...this.units.values()].filter((u) => u.state === 'new' && u.visible);
    if (!ready.length) return;
    // What is on screen now comes first (in reading order), then what is just below or above.
    const onScreen = new Map<Unit, boolean>();
    for (const u of ready) {
      const r = u.el.getBoundingClientRect();
      onScreen.set(u, r.bottom > 0 && r.top < innerHeight);
    }
    ready.sort((a, b) => Number(onScreen.get(b)) - Number(onScreen.get(a)) || a.order - b.order);
    const limit = this.batches < 2 ? FIRST_BATCH_CHARS : MAX_BATCH_CHARS;
    this.batches++;
    const batch: Unit[] = [];
    let chars = 0;
    for (const u of ready) {
      if (batch.length && (batch.length >= MAX_BATCH_ITEMS || chars + u.source.length > limit)) break;
      batch.push(u);
      chars += u.source.length;
    }
    for (const u of batch) u.state = 'sending';
    this.inflight++;
    // stop() resets the count; a request of an earlier run that ends later must not lower the new run's.
    const run = this.ctrl;
    this.send(batch).finally(() => {
      if (run !== this.ctrl) return;
      this.inflight--;
      this.changed();
      this.pump();
    });
    this.pump();
  }

  private async send(batch: Unit[]) {
    const { target, mode, engine } = this.opts;
    const markers = mode === 'replace';
    const marked = batch.map((u) => markers && u.nodes.length > 1);
    const texts = batch.map((u, i) => (marked[i] ? markSegments(u.originals.map(collapse)) : u.source));
    const signal = this.ctrl.signal;
    try {
      const out: (string | undefined)[] = engine === 'chrome' ? await chromeTranslate(batch.map((u) => u.source), target) : batch.map(() => undefined);
      // The on-device translator has no tags; those paragraphs fall back to whole-text replacement.
      out.forEach((v, i) => v !== undefined && (marked[i] = false));
      const missing = out.flatMap((v, i) => (v === undefined ? [i] : []));
      if (missing.length) {
        const res = await this.bridge.request<'text'>(
          { kind: 'text', texts: missing.map((i) => texts[i]), target, markers, context: document.title },
          signal,
        );
        if (!res.ok) throw new Error(res.error);
        missing.forEach((i, j) => (out[i] = res.texts![j]));
      }
      if (signal.aborted) return;
      this.errors = 0;
      this.error = undefined;
      batch.forEach((u, i) => this.apply(u, out[i] ?? '', marked[i]));
    } catch (e) {
      if (signal.aborted) return;
      if (e instanceof ContextGone) return this.gone();
      this.errors++;
      this.error = (e as Error).message;
      // Back off while the model is unreachable, then try those paragraphs again (twice at most).
      this.pausedUntil = Date.now() + Math.min(30_000, 1500 * 2 ** this.errors);
      for (const u of batch) {
        u.tries++;
        u.state = u.tries < 3 ? 'new' : 'failed';
      }
    }
  }

  // ---------- showing ----------

  private apply(u: Unit, tr: string, marked: boolean) {
    if (!this.on || !u.el.isConnected || this.units.get(u.el) !== u) return;
    if (u.nodes.some((n, i) => n.nodeValue !== u.originals[i])) return this.reset(u);
    const clean = collapse(stripTags(tr)).trim();
    if (!clean || norm(clean) === norm(u.source)) {
      u.state = 'same';
      return;
    }
    u.tr = clean;
    u.state = 'done';
    if (this.opts.mode === 'dual') this.insert(u);
    else this.replace(u, tr, marked);
  }

  private insert(u: Unit) {
    let anchor: Node | null = u.nodes[u.nodes.length - 1];
    while (anchor && anchor.parentNode !== u.el) anchor = anchor.parentNode;
    if (!anchor) return;
    const el = (u.trEl ??= document.createElement(TR_TAG));
    el.className = u.inline ? 'bp-i' : 'bp-b';
    el.setAttribute('lang', this.opts.target);
    if (RTL.test(this.opts.target)) el.setAttribute('dir', 'rtl');
    el.textContent = u.tr!;
    u.el.insertBefore(el, anchor.nextSibling);
  }

  private replace(u: Unit, tr: string, marked: boolean) {
    const pieces = (marked ? unmarkSegments(tr, u.nodes.length) : null) ?? [u.tr!, ...Array(u.nodes.length - 1).fill('')];
    u.nodes.forEach((n, i) => {
      const orig = u.originals[i];
      const piece = collapse(pieces[i] ?? '').trim();
      const lead = /^\s*/.exec(orig)![0];
      const trail = /\s*$/.exec(orig)![0];
      const v = piece ? `${lead ? ' ' : ''}${piece}${trail ? ' ' : ''}` : lead || trail ? ' ' : '';
      n.nodeValue = v;
      this.written.set(n, v);
    });
    u.replaced = true;
  }

  private restore(u: Unit) {
    u.trEl?.remove();
    u.trEl = undefined;
    if (u.replaced) {
      u.nodes.forEach((n, i) => {
        if (n.nodeValue === this.written.get(n)) n.nodeValue = u.originals[i];
        this.written.delete(n);
      });
      u.replaced = false;
    }
    this.io?.unobserve(u.el);
  }

  /** The page changed a paragraph: undo ours and read it again. */
  private reset(u: Unit) {
    this.restore(u);
    this.units.delete(u.el);
    for (const n of u.nodes) this.nodeUnit.delete(n);
    this.queueScan(u.el);
  }

  // ---------- following the page ----------

  private ours(n: Node): boolean {
    const el = n.nodeType === Node.ELEMENT_NODE ? (n as Element) : n.parentElement;
    return !!el && (el.tagName === 'BP-TR' || el.tagName === 'BP-ROOT' || el.tagName === 'BP-POP' || !!el.closest('bp-tr,bp-root,bp-pop'));
  }

  private onMutations(recs: MutationRecord[]) {
    if (!this.on) return;
    for (const r of recs) {
      if (r.type === 'characterData') {
        const n = r.target as Text;
        if (this.written.get(n) === n.nodeValue || this.ours(n)) continue;
        const u = this.nodeUnit.get(n);
        if (u && this.units.get(u.el) === u) this.reset(u);
        else this.queueScan(n);
        continue;
      }
      for (const n of r.addedNodes) {
        if (this.ours(n)) continue;
        if (n.nodeType === Node.ELEMENT_NODE || n.nodeType === Node.TEXT_NODE) this.queueScan(n);
      }
    }
  }

  /** Drops paragraphs that left the page and puts back translations a re-render removed. */
  private sweep() {
    if (!this.on) return;
    for (const u of [...this.units.values()]) {
      if (!u.el.isConnected) {
        this.io?.unobserve(u.el);
        this.units.delete(u.el);
      } else if (u.nodes.some((n) => !n.isConnected)) this.reset(u);
      else if (u.state === 'done' && this.opts.mode === 'dual' && u.trEl && !u.trEl.isConnected) this.insert(u);
    }
    this.pump();
    this.changed();
  }
}
