/**
 * search_sources with a hard stop, the way search_text runs a regex: in a worker terminated after
 * a deadline. Without a worker only a plain-text query runs (it cannot backtrack); a regex or a
 * preset is refused rather than run where it could hang the side panel.
 */
import { runInWorker } from '../read/worker-run';
import { searchSources, type Source, type SourceSearchArgs, type SourceSearchResult } from './sources';

/** Up to 20 MB of script text: longer than search_text's stop, still bounded. */
export const SOURCE_SEARCH_HARD_STOP_MS = 10_000;

const UNAVAILABLE = 'Regular-expression and preset search of sources is not available here (its worker could not start). Search for plain text with regex=false and no preset.';

function startWorker(): Worker | undefined {
  try {
    return typeof Worker === 'undefined' ? undefined : new Worker(new URL('./source-search-worker.ts', import.meta.url), { type: 'module' });
  } catch {
    return undefined;
  }
}

export async function runSourceSearch(sources: Source[], args: SourceSearchArgs, raw: boolean): Promise<SourceSearchResult | { error: string }> {
  const worker = startWorker();
  if (!worker) return args.regex || args.preset ? { error: UNAVAILABLE } : searchSources(sources, args, { raw });
  return runInWorker<SourceSearchResult>(worker, { sources, args, raw }, SOURCE_SEARCH_HARD_STOP_MS, {
    timeout: `The search took longer than ${SOURCE_SEARCH_HARD_STOP_MS / 1000} s and was stopped (a pattern that backtracks without end, e.g. (a+)+, or too much text). Simplify the pattern or narrow url_filter.`,
    unavailable: UNAVAILABLE,
  });
}
