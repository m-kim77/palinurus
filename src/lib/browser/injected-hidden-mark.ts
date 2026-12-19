/**
 * Injected into the page (executeScript, isolated world) when the user presses "Show on page": it
 * draws a numbered outline where a hidden control sits. Fully self-contained (Function.toString()).
 * It only draws: no page element is changed, revealed, focused, checked or clicked. The drawing is
 * inside a closed shadow root, so no snapshot, text read or script of the page sees its parts.
 */

export const HIDDEN_MARK_MS = 6000;

export interface HiddenMarkRequest {
  /** The number on the badge (the row's number in the card). */
  n: number;
  /** The snapshot ref of the control: used while it still is that hidden control. */
  ref?: number;
  role?: string;
  /** Page coordinates from the snapshot: the fallback. */
  rect: { left: number; top: number; width: number; height: number };
}

export interface HiddenMarkShown {
  n: number;
  left: number;
  top: number;
  width: number;
  height: number;
  located: 'ref' | 'rect';
}

export function markHiddenItems(requests: HiddenMarkRequest[]): HiddenMarkShown[] {
  const W = window as any;
  const MIN_SIZE = 44;
  const PAD = 10;
  const MARK_MS = 6000;
  W.__bpHiddenMark?.stop?.();

  // A ref counts only while it still is a hidden control of the same kind (snapshots renumber refs).
  const placeOf = (req: HiddenMarkRequest): { left: number; top: number; width: number; height: number; located: 'ref' | 'rect' } => {
    const el: Element | undefined = req.ref ? W.__bp?.refs?.[req.ref - 1]?.deref() : undefined;
    const meta = req.ref ? W.__bp?.meta?.[req.ref - 1] : undefined;
    if (!el || !el.isConnected || !meta?.concealed || (req.role && meta.role !== req.role)) return { ...req.rect, located: 'rect' };
    const r = el.getBoundingClientRect();
    let dx = 0;
    let dy = 0;
    for (let doc = el.ownerDocument; doc !== document; ) {
      const fe = doc.defaultView?.frameElement as HTMLElement | null;
      if (!fe) break;
      const fr = fe.getBoundingClientRect();
      dx += fr.left + fe.clientLeft;
      dy += fr.top + fe.clientTop;
      doc = fe.ownerDocument;
    }
    return { left: r.left + dx + window.scrollX, top: r.top + dy + window.scrollY, width: r.width, height: r.height, located: 'ref' };
  };

  const shown: HiddenMarkShown[] = requests.map((req) => {
    const p = placeOf(req);
    const width = Math.max(MIN_SIZE, p.width + PAD);
    const height = Math.max(MIN_SIZE, p.height + PAD);
    return { n: req.n, left: p.left + p.width / 2 - width / 2, top: p.top + p.height / 2 - height / 2, width, height, located: p.located };
  });
  if (!shown.length) return shown;

  const host = document.createElement('div');
  host.setAttribute('data-palinurus', 'highlight');
  Object.assign(host.style, { position: 'absolute', left: '0', top: '0', width: '0', height: '0', zIndex: '2147483647', pointerEvents: 'none' });
  const root = host.attachShadow({ mode: 'closed' });
  for (const s of shown) {
    const box = document.createElement('div');
    box.setAttribute('data-palinurus', 'highlight');
    Object.assign(box.style, {
      position: 'absolute', left: `${s.left}px`, top: `${s.top}px`, width: `${s.width}px`, height: `${s.height}px`, boxSizing: 'border-box',
      border: '3px solid #ff2d95', borderRadius: '6px', boxShadow: '0 0 0 2px #fff, 0 0 0 4px #111, 0 0 12px 4px rgba(255,45,149,.6)',
      pointerEvents: 'none', zIndex: '2147483647',
    });
    const badge = document.createElement('div');
    Object.assign(badge.style, {
      position: 'absolute', left: '-3px', top: '-26px', minWidth: '22px', height: '22px', padding: '0 5px', boxSizing: 'border-box', borderRadius: '11px',
      background: '#ff2d95', color: '#fff', font: '700 13px/22px system-ui, sans-serif', textAlign: 'center', border: '2px solid #fff', pointerEvents: 'none',
    });
    badge.textContent = String(s.n);
    box.appendChild(badge);
    root.appendChild(box);
  }

  const first = shown[0];
  window.scrollTo({ left: Math.max(0, first.left + first.width / 2 - window.innerWidth / 2), top: Math.max(0, first.top + first.height / 2 - window.innerHeight / 2), behavior: 'instant' as ScrollBehavior });
  document.documentElement.appendChild(host);
  const stop = () => {
    clearTimeout(timer);
    host.remove();
    if (W.__bpHiddenMark?.host === host) delete W.__bpHiddenMark;
  };
  const timer = setTimeout(stop, MARK_MS);
  W.__bpHiddenMark = { host, shadow: root, stop };
  return shown;
}
