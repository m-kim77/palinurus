/**
 * One agent run at a time per panel: the chat and the automation tab share
 * the target tab, so while one of them drives it the other waits.
 */
type Listener = (busy: boolean) => void;
let busy = false;
const listeners = new Set<Listener>();

export const runLock = {
  get busy() {
    return busy;
  },
  set(b: boolean) {
    if (busy === b) return;
    busy = b;
    for (const l of listeners) l(b);
  },
  /**
   * Takes the lock now, in the same step as the check, or returns undefined when it is taken. The
   * returned function lets go of it once; nothing awaited between check and take can slip in.
   */
  tryTake(): (() => void) | undefined {
    if (busy) return undefined;
    runLock.set(true);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      runLock.set(false);
    };
  },
  subscribe(l: Listener) {
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  },
};
