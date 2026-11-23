/**
 * sleep() that keeps its pace while the side panel is hidden (Chrome
 * minimized or covered by another app). Chrome throttles timers on hidden
 * pages to once a second, and after five minutes to about once a minute,
 * which would stall the agent between actions. Timers in a dedicated worker
 * aren't throttled, so the waiting happens there.
 */
let worker: Worker | null | undefined;
const pending = new Map<number, () => void>();
let seq = 0;

function getWorker(): Worker | null {
  if (worker !== undefined) return worker;
  try {
    worker = new Worker(new URL('./timer-worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (e: MessageEvent<number>) => {
      pending.get(e.data)?.();
      pending.delete(e.data);
    };
    worker.onerror = () => {
      // Fall back to plain timers and release anything still waiting.
      worker = null;
      for (const resolve of pending.values()) setTimeout(resolve, 0);
      pending.clear();
    };
  } catch {
    worker = null;
  }
  return worker;
}

/** Resolves after `ms`, or right away when `signal` aborts (so "stop" doesn't wait out a long pause). */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  const w = typeof Worker === 'undefined' ? null : getWorker();
  const wait = !w
    ? new Promise<void>((resolve) => setTimeout(resolve, ms))
    : new Promise<void>((resolve) => {
        const id = ++seq;
        pending.set(id, resolve);
        w.postMessage({ id, ms });
      });
  if (!signal) return wait;
  return new Promise((resolve) => {
    const done = () => {
      signal.removeEventListener('abort', done);
      resolve();
    };
    signal.addEventListener('abort', done);
    wait.then(done);
  });
}
