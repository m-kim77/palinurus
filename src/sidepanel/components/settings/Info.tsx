import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { t } from '../../../lib/i18n';

/** How long the pointer rests on the ⓘ before its text shows. */
export const HOVER_DELAY_MS = 400;
/** Space kept between the open text and the edges of the panel. */
const EDGE_GAP_PX = 8;

/** Where the open text sits: moved sideways by `shift` px, and above the ⓘ when there is more room there. */
interface Placement {
  shift: number;
  up: boolean;
}
const BELOW: Placement = { shift: 0, up: false };

/** The visible top and bottom of the nearest scrolling box around `el`, or of the window. */
function visibleBounds(el: HTMLElement): { top: number; bottom: number } {
  for (let box = el.parentElement; box; box = box.parentElement) {
    const { overflowY } = getComputedStyle(box);
    if (overflowY === 'auto' || overflowY === 'scroll') {
      const r = box.getBoundingClientRect();
      return { top: Math.max(r.top, 0), bottom: Math.min(r.bottom, window.innerHeight) };
    }
  }
  return { top: 0, bottom: window.innerHeight };
}

/** Where the text fits best: inside the panel sideways, and on the side of the ⓘ with more room when it does not fit below. */
export function placementFor(pop: DOMRect, button: DOMRect, bounds: { top: number; bottom: number }): Placement {
  const over = pop.right - (window.innerWidth - EDGE_GAP_PX);
  const shift = over > 0 ? -Math.min(over, pop.left - EDGE_GAP_PX) : 0;
  const below = bounds.bottom - button.bottom - EDGE_GAP_PX;
  const above = button.top - bounds.top - EDGE_GAP_PX;
  return { shift, up: pop.height > below && above > below };
}

interface InfoProps {
  children: React.ReactNode;
  testId?: string;
}

/**
 * An ⓘ next to a heading or label whose explanation shows when the pointer rests on it, and stays
 * when it is pressed (also with the keyboard, and on touch). Escape or a press elsewhere closes it.
 * The text is out of the page while closed, so a long explanation takes no room.
 */
export function Info({ children, testId = 'info' }: InfoProps) {
  const [hovered, setHovered] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [place, setPlace] = useState<Placement>(BELOW);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const popRef = useRef<HTMLSpanElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const id = useId();
  const open = hovered || pinned;

  const stopTimer = () => clearTimeout(timer.current);
  useEffect(() => stopTimer, []);

  const close = () => {
    stopTimer();
    setHovered(false);
    setPinned(false);
  };

  // A press anywhere but on the ⓘ or its text closes it.
  useEffect(() => {
    if (!pinned) return;
    const onDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) close();
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [pinned]);

  // Measured as it opens, while it still sits in its first place below the ⓘ.
  useLayoutEffect(() => {
    if (!open) return setPlace(BELOW);
    const pop = popRef.current;
    const button = btnRef.current;
    if (!pop || !button) return;
    setPlace(placementFor(pop.getBoundingClientRect(), button.getBoundingClientRect(), visibleBounds(button)));
  }, [open]);

  const onEnter = () => {
    stopTimer();
    timer.current = setTimeout(() => setHovered(true), HOVER_DELAY_MS);
  };
  const onLeave = (e: React.MouseEvent) => {
    if (wrapRef.current?.contains(e.relatedTarget as Node | null)) return;
    stopTimer();
    setHovered(false);
  };
  const onPress = () => {
    stopTimer();
    if (pinned) return close();
    setPinned(true);
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== 'Escape' || !open) return;
    e.stopPropagation();
    close();
    btnRef.current?.focus();
  };

  return (
    <span className="info" ref={wrapRef} onMouseOver={onEnter} onMouseOut={onLeave} onKeyDown={onKeyDown}>
      <button ref={btnRef} type="button" className="info-btn" data-testid={`${testId}-btn`} aria-label={t('설명 보기', 'About this')} aria-expanded={open} aria-controls={open ? id : undefined} onClick={onPress}>
        i
      </button>
      {open && (
        <span ref={popRef} id={id} role="note" className={`info-pop${place.up ? ' up' : ''}`} data-testid={`${testId}-pop`} style={place.shift ? { transform: `translateX(${place.shift}px)` } : undefined}>
          {children}
        </span>
      )}
    </span>
  );
}
