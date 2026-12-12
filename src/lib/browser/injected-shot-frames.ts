/**
 * Injected into every frame with chrome.scripting.executeScript({ allFrames: true, func }) and
 * serialized with Function.toString(): self-contained, no imports. Each frame says where it sits
 * among the frames and which frames below it are shown, so a shown frame no copy of the script
 * answered from (Chrome skips some frames without an error) can be found. See shot-frames.ts.
 */

/** A frame below this one, shown at a size that could hold a field. */
export interface ShownChild {
  /** Its index in window.frames. */
  index: number;
  /** The address its element loads (src or data); empty when the element was not found. */
  src: string;
}

export interface FrameLayout {
  /** Where this frame sits among the frames, from the top page down; null when that cannot be told. */
  path: number[] | null;
  shown: ShownChild[];
}

export function frameLayout(): FrameLayout {
  /** Kept in step with MIN_FIELD_PX in shot-frames.ts (no imports here). */
  const MIN_PX = 10;
  const MAX_DEPTH = 50;
  const pathOf = (win: Window): number[] | null => {
    const path: number[] = [];
    let cur = win;
    for (let i = 0; i < MAX_DEPTH && cur !== cur.top; i++) {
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
  const owners = Array.from(document.querySelectorAll('iframe,frame,object,embed')) as HTMLIFrameElement[];
  const hidden = (el: Element): boolean => {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width < MIN_PX || r.height < MIN_PX || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0;
  };
  const shown: ShownChild[] = [];
  for (let j = 0; j < window.frames.length; j++) {
    // An element not found (an embed, a frame in a shadow root) counts as shown.
    const el = owners.find((o) => o.contentWindow === window.frames[j]);
    if (el && hidden(el)) continue;
    shown.push({ index: j, src: el ? el.src || (el as unknown as HTMLObjectElement).data || '' : '' });
  }
  return { path: pathOf(window), shown };
}
