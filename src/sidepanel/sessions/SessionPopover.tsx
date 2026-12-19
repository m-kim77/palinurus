import { useEffect, useRef, type ReactNode } from 'react';

function isTrigger(pop: HTMLElement, target: EventTarget | null) {
  return target instanceof Node && pop.parentElement?.querySelector('.ss-tool[aria-expanded="true"]')?.contains(target);
}

/** Only leaving the actual list dismisses it. Moving from its button into the list must not. */
export function SessionPopover({ children, onDismiss }: { children: ReactNode; onDismiss: () => void }) {
  const popover = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const outside = (event: PointerEvent) => {
      const pop = popover.current;
      const target = event.target;
      if (!pop || !(target instanceof Node) || pop.contains(target)) return;
      // The trigger handles its own toggle. Closing on pointerdown would reopen it on click.
      if (isTrigger(pop, target)) return;
      onDismiss();
    };
    document.addEventListener('pointerdown', outside, true);
    window.addEventListener('blur', onDismiss);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('blur', onDismiss);
    };
  }, [onDismiss]);

  return (
    <div className="ss-pop" ref={popover} onPointerLeave={(event) => {
      if (event.pointerType === 'mouse' && !event.buttons && !isTrigger(event.currentTarget, event.relatedTarget)) onDismiss();
    }}>
      {children}
    </div>
  );
}
