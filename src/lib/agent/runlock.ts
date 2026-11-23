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
  subscribe(l: Listener) {
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  },
};
