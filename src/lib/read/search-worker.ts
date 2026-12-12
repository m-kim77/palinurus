// Runs one search_text search off the side panel's thread, so a pattern that backtracks without
// end can be stopped by terminating the worker (see search-run.ts).
import { searchText } from './search';
import type { SearchArgs } from './limits';

self.onmessage = (e: MessageEvent<{ text: string; args: SearchArgs }>) => {
  self.postMessage(searchText(e.data.text, e.data.args));
};
