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
  /** Visibility is checked at most this often after a change, and again at this pace while an added node has not shown yet (a CSS fade-in changes nothing the observer sees). */
  const CHECK_MS = 50;
  const RECHECK_MS = 100;
  const LIVE = '[aria-live]:not([aria-live="off"]),[role=alert],[role=status]';
  const SKIP_TAGS = ['SCRIPT', 'STYLE', 'LINK', 'META', 'NOSCRIPT', 'TEMPLATE'];
  const now = () => performance.now();
  const elOf = (n: Node): Element | null => (n.nodeType === 1 ? (n as Element) : n.parentElement);
  /** The text as shown (innerText, so hidden parts and CSS text-transform count as on screen). */
  const textOf = (n: Node): string => {
    const raw = n.nodeType === 1 ? ((n as HTMLElement).innerText ?? n.textContent) : n.nodeValue;
    return (raw ?? '').replace(/\s+/g, ' ').trim();
  };
  /** For comparing text however its whitespace and case are laid out. */
  const squash = (s: string) => s.toLowerCase().replace(/\s+/g, '');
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
  /** A node inside one already followed is part of that notice, not a notice of its own. */
  const insideTracked = (n: Node): boolean => {
    for (let p = n.parentNode; p; p = p.parentNode) if (tracked.has(p)) return true;
    return false;
  };
  document.querySelectorAll(LIVE).forEach((r) => live.set(r, { text: textOf(r), at: now(), initial: true }));

  let timer: ReturnType<typeof setTimeout> | undefined;
  const refresh = () => {
    timer = undefined;
    const t = now();
    let waiting = false;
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
      else waiting = true;
    }
    if (waiting) schedule(RECHECK_MS);
  };
  const schedule = (ms: number) => {
    if (timer === undefined) timer = setTimeout(refresh, ms);
  };
  const liveChanged = (region: Element) => {
    const t = now();
    const text = textOf(region);
    const prev = live.get(region);
    if (prev && prev.text === text) return;
    if (prev && prev.text && !prev.initial) note(prev.text, t - prev.at);
    live.set(region, { text, at: t, initial: false });
  };
  const follow = (n: Node) => {
    if (tracked.size >= TRACK_CAP || (n.nodeType !== 1 && n.nodeType !== 3)) return;
    if (n.nodeType === 1 && SKIP_TAGS.includes((n as Element).tagName)) return;
    if (tracked.has(n) || insideTracked(n) || (n.textContent ?? '').length > TEXT_CAP) return;
    tracked.set(n, { text: '', since: null });
  };
  const observer = new MutationObserver((muts) => {
    const regions = new Set<Element>();
    for (const m of muts) {
      m.addedNodes.forEach(follow);
      const region = elOf(m.target)?.closest(LIVE);
      if (region) regions.add(region);
    }
    schedule(CHECK_MS);
    regions.forEach(liveChanged);
  });
  observer.observe(document, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['style', 'class', 'hidden', 'aria-hidden', 'open'] });
  const safety = setTimeout(() => W.__bpBrief?.stop(), safetyMs);
  const watch: BriefWatch = {
    stop: () => {
      observer.disconnect();
      clearTimeout(safety);
      if (timer !== undefined) clearTimeout(timer);
      refresh();
      if (timer !== undefined) clearTimeout(timer);
      if (W.__bpBrief === watch) delete W.__bpBrief;
      // What the page still shows is in the snapshot already.
      const onPage = squash(document.body?.innerText ?? '');
      return gone.filter((g) => !onPage.includes(squash(g.text)));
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
