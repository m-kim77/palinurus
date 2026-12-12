/**
 * Runs one job in a worker that is terminated after a deadline: a regular expression can backtrack
 * for minutes and cannot be interrupted any other way. Any failure of the worker is an error result.
 */
export function runInWorker<T>(worker: Worker, payload: unknown, hardStopMs: number, errors: { timeout: string; unavailable: string }): Promise<T | { error: string }> {
  return new Promise((resolve) => {
    const done = (r: T | { error: string }) => {
      clearTimeout(timer);
      worker.terminate();
      resolve(r);
    };
    const timer = setTimeout(() => done({ error: errors.timeout }), hardStopMs);
    worker.onmessage = (e: MessageEvent<T | { error: string }>) => done(e.data);
    worker.onerror = () => done({ error: errors.unavailable });
    worker.onmessageerror = () => done({ error: errors.unavailable });
    worker.postMessage(payload);
  });
}
