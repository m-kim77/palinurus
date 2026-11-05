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

export function sleep(ms: number): Promise<void> {
  const w = typeof Worker === 'undefined' ? null : getWorker();
  if (!w) return new Promise((resolve) => setTimeout(resolve, ms));
  return new Promise((resolve) => {
    const id = ++seq;
    pending.set(id, resolve);
    w.postMessage({ id, ms });
  });
}
