/**
 * Injected with chrome.scripting.executeScript({ func }) and serialized with Function.toString():
 * each function is self-contained. While an action runs, a MutationObserver in the extension's
 * isolated world notes nodes that are added and later removed or hidden, and text that changes in
 * aria-live, role=alert and role=status regions. Nothing runs when no action does: the watch is
 * started by the action, stopped by it, ends itself after `safetyMs`, and a new document has none.
 */
import type { BriefRaw } from './brief';

interface BriefWatch {
  stop: () => BriefRaw[];
}

export function startBriefWatch(safetyMs: number): boolean {
  const W = window as unknown as { __bpBrief?: BriefWatch };
  W.__bpBrief?.stop();
  /** Added nodes followed; a node with a page's worth of text is content, not a notice. */
  const TRACK_CAP = 200;
  const GONE_CAP = 50;
  const TEXT_CAP = 1000;
  const LIVE = '[aria-live]:not([aria-live="off"]),[role=alert],[role=status]';
  const now = () => performance.now();
  const elOf = (n: Node): Element | null => (n.nodeType === 1 ? (n as Element) : n.parentElement);
  const textOf = (n: Node) => (n.textContent ?? '').replace(/\s+/g, ' ').trim();
  const visible = (n: Node): boolean => {
    const e = elOf(n);
    if (!e || !n.isConnected) return false;
    const ce = e as Element & { checkVisibility?: (o: object) => boolean };
    if (typeof ce.checkVisibility === 'function') return ce.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const tracked = new Map<Node, { text: string; since: number | null }>();
  const live = new Map<Element, { text: string; at: number; initial: boolean }>();
  const gone: BriefRaw[] = [];
  const note = (text: string, ms: number) => {
    if (text && gone.length < GONE_CAP) gone.push({ text: text.slice(0, TEXT_CAP), ms: Math.round(ms) });
  };
  document.querySelectorAll(LIVE).forEach((r) => live.set(r, { text: textOf(r), at: now(), initial: true }));

  const refresh = () => {
    const t = now();
    for (const [n, rec] of tracked) {
      if (visible(n)) {
        const tx = textOf(n);
        if (tx) rec.text = tx;
        if (rec.since == null) rec.since = t;
        continue;
      }
      if (rec.since != null) note(rec.text, t - rec.since);
      rec.since = null;
      if (!n.isConnected) tracked.delete(n);
    }
  };
  const liveChanged = (region: Element) => {
    const t = now();
    const text = textOf(region);
    const prev = live.get(region);
    if (prev && prev.text === text) return;
    if (prev && prev.text && !prev.initial) note(prev.text, t - prev.at);
    live.set(region, { text, at: t, initial: false });
  };
  const observer = new MutationObserver((muts) => {
    const regions = new Set<Element>();
    for (const m of muts) {
      m.addedNodes.forEach((n) => {
        if (tracked.size >= TRACK_CAP || (n.nodeType !== 1 && n.nodeType !== 3)) return;
        if (n.nodeType === 1 && ['SCRIPT', 'STYLE', 'LINK', 'META', 'NOSCRIPT', 'TEMPLATE'].includes((n as Element).tagName)) return;
        if (textOf(n).length > TEXT_CAP) return;
        tracked.set(n, { text: '', since: null });
      });
      const region = elOf(m.target)?.closest(LIVE);
      if (region) regions.add(region);
    }
    refresh();
    regions.forEach(liveChanged);
  });
  observer.observe(document, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['style', 'class', 'hidden', 'aria-hidden', 'open'] });
  const timer = setTimeout(() => W.__bpBrief?.stop(), safetyMs);
  const watch: BriefWatch = {
    stop: () => {
      observer.disconnect();
      clearTimeout(timer);
      refresh();
      if (W.__bpBrief === watch) delete W.__bpBrief;
      // What the page still shows is in the snapshot already.
      const onPage = (document.body?.innerText ?? '').replace(/\s+/g, ' ');
      return gone.filter((g) => !onPage.includes(g.text));
    },
  };
  W.__bpBrief = watch;
  return true;
}

/** What the watch saw, and the watch ended; null when this document has none (a navigation, or none was started). */
export function stopBriefWatch(): BriefRaw[] | null {
  const W = window as unknown as { __bpBrief?: BriefWatch };
  return W.__bpBrief ? W.__bpBrief.stop() : null;
}
