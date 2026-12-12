/** ask_page: reader failures as the model (and so the user) can act on them. */
import { LLMError } from '../providers/types';

const SETTINGS = 'Settings → Model in the Palinurus side panel';

export function readerErrorText(e: unknown, connection: { name: string; model: string }): string {
  const msg = e instanceof Error ? e.message : String(e);
  const who = `the reader model (${connection.name}: ${connection.model || 'no model set'})`;
  if (e instanceof LLMError && e.status === 404 && (e.code === 'model_not_found' || e.param === 'model' || /model/i.test(msg))) {
    return `ask_page failed: ${who} is not loaded or does not exist on its server. Ask the user to load it in that app, or to pick another reader model in ${SETTINGS}.`;
  }
  if (e instanceof LLMError && (e.status === 401 || e.status === 403)) return `ask_page failed: ${who} refused the API key (HTTP ${e.status}). Ask the user to check the key in ${SETTINGS}.`;
  if (e instanceof LLMError && e.status === 400 && /context|too long|maximum.*tokens|n_ctx|exceeds/i.test(msg)) {
    return `ask_page failed: the text did not fit the context of ${who}. Ask with a smaller offset/length or refs, or ask the user to raise the connection's context length in ${SETTINGS}.`;
  }
  if (/connection failed|failed to fetch|timed out|ECONNREFUSED/i.test(msg)) return `ask_page failed: ${msg} Ask the user to start that server, or to pick another reader model in ${SETTINGS}.`;
  return `ask_page failed: ${who} returned an error: ${msg.slice(0, 300)}`;
}
