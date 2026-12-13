/**
 * The activity indicators drawn in a page: a pulsing border in the worker's colour, a small chip
 * saying who is doing what, and the AI's cursor. These functions run in the page (the extension's
 * isolated world) through chrome.scripting, so each one is self-contained.
 *
 * Out of the way of the page and of the AI alike: one host element with a closed shadow root,
 * pointer-events off (clicks and elementFromPoint go through it), aria-hidden and inert (not in
 * the accessibility tree or page text), outside <body> (not in snapshots). Screenshots hide it.
 */

export interface OverlayPaint {
  color: string;
  /** The chip: "Claude Sonnet 5.5 · 클릭 중". */
  text: string;
  /** Shown big for a moment when the worker has just come to this tab; null: no arrival. */
  arrive: string | null;
  /** Border and chip shown (the cursor alone otherwise). */
  border: boolean;
  /** The cursor's name tag. */
  who: string;
}

interface OverlayHandle {
  host: HTMLElement;
  frame: HTMLElement;
  chip: HTMLElement;
  text: HTMLElement;
  cursor: HTMLElement;
  tag: HTMLElement;
  x: number;
  y: number;
  arriveTimer?: ReturnType<typeof setTimeout>;
  idle: string;
  hides?: number;
}

/** Draws or updates the indicators; false when the page cannot hold them (no document element). */
export function paintOverlay(p: OverlayPaint): boolean {
  const KEY = '__palinurusActivity';
  const W = window as unknown as Record<string, OverlayHandle | undefined>;
  let o = W[KEY];
  if (!o || !o.host.isConnected) {
    if (!document.documentElement) return false;
    const el = (tag: string, cls: string, parent: Node) => {
      const n = document.createElement(tag);
      n.className = cls;
      parent.appendChild(n);
      return n;
    };
    const host = document.createElement('div');
    host.setAttribute('data-palinurus', 'activity');
    host.setAttribute('aria-hidden', 'true');
    host.setAttribute('inert', '');
    host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;contain:strict;';
    const root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      :host{--c:#187E80;--ms:320ms}
      .frame{position:fixed;inset:0;border:3px solid var(--c);border-radius:2px;box-sizing:border-box;
        box-shadow:inset 0 0 16px color-mix(in srgb,var(--c) 45%,transparent);animation:pulse 2.4s ease-in-out infinite;transition:border-width .3s,box-shadow .3s}
      .frame.arrive{border-width:6px;box-shadow:inset 0 0 42px color-mix(in srgb,var(--c) 70%,transparent);animation:none}
      @keyframes pulse{0%,100%{opacity:.55}50%{opacity:1}}
      .chip{position:fixed;left:50%;bottom:12px;transform:translateX(-50%);display:flex;align-items:center;gap:7px;max-width:70vw;
        padding:5px 12px 5px 5px;border-radius:999px;background:rgba(25,63,82,.92);color:#fff;
        font:500 12px/1.3 system-ui,-apple-system,'Noto Sans KR',sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.22);transition:font-size .3s,padding .3s}
      .chip.arrive{font-size:14px;padding:8px 16px 8px 8px}
      .badge{flex:none;width:20px;height:20px;border-radius:50%;background:#FBF6EA;display:flex;align-items:center;justify-content:center}
      .text{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .cursor{position:fixed;left:0;top:0;transform:translate(-100px,-100px);transition:transform var(--ms) cubic-bezier(.3,.7,.3,1);opacity:0}
      .cursor.on{opacity:1}
      .tag{position:absolute;left:16px;top:18px;padding:2px 7px;border-radius:6px;background:var(--c);color:#fff;white-space:nowrap;
        font:600 11px/1.3 system-ui,-apple-system,'Noto Sans KR',sans-serif}
      .ripple{position:fixed;width:34px;height:34px;margin:-17px 0 0 -17px;border-radius:50%;border:2px solid var(--c);animation:ripple .45s ease-out forwards}
      @keyframes ripple{from{transform:scale(.3);opacity:1}to{transform:scale(1.4);opacity:0}}
      [hidden]{display:none!important}
      @media (prefers-reduced-motion:reduce){.frame{animation:none;opacity:.85}.cursor{transition:none}.ripple{display:none}}
    `;
    root.appendChild(style);
    const frame = el('div', 'frame', root);
    const chip = el('div', 'chip', root);
    const badge = el('span', 'badge', chip);
    const svgNs = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNs, 'svg');
    svg.setAttribute('viewBox', '6 30 118 100');
    svg.setAttribute('width', '15');
    svg.setAttribute('height', '15');
    const body = document.createElementNS(svgNs, 'path');
    body.setAttribute(
      'd',
      'M36 79Q39 75 43 74L44 70L46 72L50 69L51 65L53 68L57 65L59 61L61 64L65 62L67 59L68 63L74 60L71 66L75 65Q71 74 64 80Q55 87 40 90Q37 88 36 79Z M34 79Q28 80 24 85Q23 91 30 96L38 90Q35 85 34 79Z M22 86Q17 90 16 95Q17 99 24 102L29 97Q24 94 22 86Z M15 97Q12 100 12 105Q15 109 21 108L23 103Q18 102 15 97Z M12 107Q10 111 12 114Q15 116 20 113L21 110Q15 111 12 107Z M12 115Q9 117 10 123Q12 126 17 124L16 116Z M17 116Q16 123 20 125Q24 126 26 123L20 115Z M21 114Q25 124 30 122Q35 119 29 116L23 113Z M65 65C77 44 96 35 114 35.4L114 37C94 38 78 47 68 66Z M70 68C83 56 98 49 109 50Q116 50 120 53C106 48 87 56 72 69Z',
    );
    body.setAttribute('fill', 'var(--c)');
    const legs = document.createElementNS(svgNs, 'path');
    legs.setAttribute('d', 'M43 90L43 96Q41 102 36 106 M49 88L54 93Q54 101 50 108 M57 85L64 90Q67 95 65 101 M64 81L73 82Q78 86 79 92');
    legs.setAttribute('fill', 'none');
    legs.setAttribute('stroke', 'var(--c)');
    legs.setAttribute('stroke-width', '2.8');
    legs.setAttribute('stroke-linecap', 'round');
    svg.append(body, legs);
    badge.appendChild(svg);
    const text = el('span', 'text', chip);
    const cursor = el('div', 'cursor', root);
    const arrow = document.createElementNS(svgNs, 'svg');
    arrow.setAttribute('width', '22');
    arrow.setAttribute('height', '22');
    arrow.setAttribute('viewBox', '0 0 22 22');
    const tip = document.createElementNS(svgNs, 'path');
    tip.setAttribute('d', 'M2 2L2 18L6.5 13.8L9.6 20.4L12.6 19L9.6 12.6L16 12.2Z');
    tip.setAttribute('fill', 'var(--c)');
    tip.setAttribute('stroke', '#fff');
    tip.setAttribute('stroke-width', '1.6');
    tip.setAttribute('stroke-linejoin', 'round');
    arrow.appendChild(tip);
    cursor.appendChild(arrow);
    const tag = el('span', 'tag', cursor);
    document.documentElement.appendChild(host);
    o = { host, frame, chip, text, cursor, tag, x: -1, y: -1, idle: '' };
    W[KEY] = o;
  }
  const h = o;
  h.host.style.setProperty('--c', p.color);
  h.frame.hidden = !p.border;
  h.chip.hidden = !p.border;
  h.tag.textContent = p.who;
  h.idle = p.text;
  if (p.arrive) {
    clearTimeout(h.arriveTimer);
    h.text.textContent = p.arrive;
    h.frame.classList.add('arrive');
    h.chip.classList.add('arrive');
    h.arriveTimer = setTimeout(() => {
      h.frame.classList.remove('arrive');
      h.chip.classList.remove('arrive');
      h.text.textContent = h.idle;
      h.arriveTimer = undefined;
    }, 1600);
  } else if (!h.arriveTimer) {
    h.text.textContent = p.text;
  }
  return true;
}

/**
 * Moves the AI's cursor to (x, y) (viewport CSS px) over `ms`, with a ripple when it clicks;
 * the cursor first appears a little before the target. False when nothing is painted here.
 */
export function glideCursor(x: number, y: number, ms: number, click: boolean): boolean {
  const o = (window as unknown as Record<string, OverlayHandle | undefined>).__palinurusActivity;
  if (!o || !o.host.isConnected) return false;
  o.host.style.setProperty('--ms', `${ms}ms`);
  if (o.x < 0) {
    o.cursor.style.transition = 'none';
    o.cursor.style.transform = `translate(${Math.max(0, x - 70)}px,${Math.max(0, y - 50)}px)`;
    void o.cursor.offsetWidth;
    o.cursor.style.transition = '';
  }
  o.cursor.classList.add('on');
  o.cursor.style.transform = `translate(${x}px,${y}px)`;
  o.x = x;
  o.y = y;
  if (click) {
    const r = document.createElement('div');
    r.className = 'ripple';
    r.style.left = `${x}px`;
    r.style.top = `${y}px`;
    r.style.animationDelay = `${ms}ms`;
    o.cursor.parentNode?.appendChild(r);
    setTimeout(() => r.remove(), ms + 600);
  }
  return true;
}

/** Removes any pending click ripple when a cursor glide is stopped before arriving. */
export function cancelGlide(): void {
  const o = (window as unknown as Record<string, OverlayHandle | undefined>).__palinurusActivity;
  if (!o) return;
  for (const r of o.cursor.parentNode?.querySelectorAll('.ripple') ?? []) r.remove();
}

/** Hides the indicators (true) for a screenshot, or shows them again. Reference-counted across overlapping captures. */
export function setOverlayHidden(hidden: boolean): boolean | Promise<boolean> {
  const o = (window as unknown as Record<string, OverlayHandle | undefined>).__palinurusActivity;
  if (!o || !o.host.isConnected) return false;
  if (!hidden) {
    o.hides = Math.max(0, (o.hides ?? 1) - 1);
    if (o.hides === 0) o.host.style.visibility = 'visible';
    return false;
  }
  o.hides = (o.hides ?? 0) + 1;
  if (o.host.style.visibility !== 'hidden') {
    o.host.style.visibility = 'hidden';
    void o.host.offsetWidth;
  }
  if (typeof requestAnimationFrame !== 'function') return true;
  // Wait for Chromium's compositor so captureVisibleTab does not catch the border's last frame.
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(true), 50);
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        clearTimeout(timer);
        resolve(true);
      }),
    );
  });
}

/** Takes the indicators away. */
export function clearOverlay(): void {
  const W = window as unknown as Record<string, OverlayHandle | undefined>;
  const o = W.__palinurusActivity;
  if (!o) return;
  clearTimeout(o.arriveTimer);
  o.host.remove();
  delete W.__palinurusActivity;
}
