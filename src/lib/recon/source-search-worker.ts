// Runs one search_sources search off the side panel's thread, so a pattern that backtracks without
// end can be stopped by terminating the worker (see source-search-run.ts).
import { searchSources, type Source, type SourceSearchArgs } from './sources';

self.onmessage = (e: MessageEvent<{ sources: Source[]; args: SourceSearchArgs; raw: boolean }>) => {
  try {
    self.postMessage(searchSources(e.data.sources, e.data.args, { raw: e.data.raw }));
  } catch (err) {
    self.postMessage({ error: `The search failed: ${err instanceof Error ? err.message : String(err)}` });
  }
};
