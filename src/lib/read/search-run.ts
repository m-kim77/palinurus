/**
 * search_text with a hard stop. A regular expression can backtrack for minutes on one line and
 * cannot be interrupted, so regex searches run in a worker that is terminated after a deadline.
 * Plain-text queries are escaped and cannot backtrack: they run here. Without a worker a regex
 * search is refused rather than run where it could hang the side panel.
 */
import { compilePattern, searchText, SEARCH_BUDGET_MS, type SearchResult } from './search';
import type { SearchArgs } from './limits';

/** How long a regex search may take in all before the worker is terminated. */
export const SEARCH_HARD_STOP_MS = SEARCH_BUDGET_MS + 1000;

const REGEX_UNAVAILABLE = 'Regular-expression search is not available here (its worker could not start). Search for plain text with regex=false.';

function startWorker(): Worker | undefined {
  try {
    return typeof Worker === 'undefined' ? undefined : new Worker(new URL('./search-worker.ts', import.meta.url), { type: 'module' });
  } catch {
    return undefined;
  }
}

export async function runSearch(text: string, args: SearchArgs): Promise<SearchResult | { error: string }> {
  // A bad pattern is reported at once, without a worker.
  const pattern = compilePattern(args.query, args.regex);
  if ('error' in pattern) return pattern;
  if (!args.regex) return searchText(text, args);
  const worker = startWorker();
  if (!worker) return { error: REGEX_UNAVAILABLE };
  return new Promise((resolve) => {
    const done = (r: SearchResult | { error: string }) => {
      clearTimeout(timer);
      worker.terminate();
      resolve(r);
    };
    const timer = setTimeout(
      () => done({ error: `The pattern took longer than ${SEARCH_HARD_STOP_MS / 1000} s and was stopped (it probably backtracks without end, e.g. nested repeats like (a+)+). Simplify it, or search for plain text with regex=false.` }),
      SEARCH_HARD_STOP_MS,
    );
    worker.onmessage = (e: MessageEvent<SearchResult | { error: string }>) => done(e.data);
    worker.onerror = () => done({ error: REGEX_UNAVAILABLE });
    worker.onmessageerror = () => done({ error: REGEX_UNAVAILABLE });
    worker.postMessage({ text, args });
  });
}
