import type { ChatMessage, LLMClient, ToolCall } from '../providers/types';
import { announcesAction, delegatesAction, pruneHistory } from './history';
import { executeTool, getToolDefs, type ToolContext, type ToolOutput } from './tools';

export function buildSystemPrompt(ctx: Pick<ToolContext, 'folders' | 'vision'>) {
  const folderLine = ctx.folders.length
    ? `\nThe user connected these local folders, readable with list_files/read_file: ${ctx.folders.map((f) => f.name).join(', ')}.`
    : '';
  return `You are Browser Pilot, an assistant that operates the user's Chrome tab.

You receive the page as a text snapshot: interactive elements are listed as [number] role "name". Use that number as \`ref\` in tools.
Rules:
- Only use refs from the MOST RECENT snapshot. After every action you get a new snapshot; refs may change.
- Do one action at a time and check the new snapshot before the next action.
- If an element is missing, scroll or call get_page. If something fails twice, try another approach or ask the user.
- To fill a form: type into each field, then click the submit button.
- When the task is done (or you just need to answer a question about the page), reply with a short answer and NO tool call. Don't prefix it with "Final answer".
- Ask the user before purchases, payments, sending messages, deleting data or other irreversible actions.
- Never invent information that is not on the page or in a file.
- Always reply in the language of the user's own words (e.g. Korean if they wrote Korean), even if the page is in another language.${ctx.vision ? '\n- A screenshot tool is available when the text snapshot is not enough.' : ''}${folderLine}`;
}

export type AgentEvent =
  | { type: 'thinking' }
  | { type: 'assistant'; content: string; reasoning?: string; toolCalls: ToolCall[] }
  | { type: 'context-full'; used: number; limit: number }
  | { type: 'tool-start'; call: ToolCall }
  | { type: 'tool-end'; call: ToolCall; output: ToolOutput }
  | { type: 'done'; reason: 'answer' | 'max-steps' | 'aborted' | 'error'; error?: string };

export interface RunOptions {
  client: LLMClient;
  /** Context window, if known (Ollama num_ctx) — used to warn about silent truncation. */
  contextLimit?: number;
  ctx: ToolContext;
  /** Full conversation including the new user message; mutated in place. */
  history: ChatMessage[];
  maxSteps: number;
  signal: AbortSignal;
  onEvent: (e: AgentEvent) => void;
}

export async function runAgent({ client, contextLimit, ctx, history, maxSteps, signal, onEvent }: RunOptions) {
  let warned = false;
  let nudged = false;
  const tools = getToolDefs(ctx);
  const system: ChatMessage = { role: 'system', content: buildSystemPrompt(ctx) };
  try {
    for (let step = 0; step < maxSteps; step++) {
      if (signal.aborted) return onEvent({ type: 'done', reason: 'aborted' });
      onEvent({ type: 'thinking' });
      const res = await client.chat([system, ...pruneHistory(history)], tools, signal);
      if (signal.aborted) return onEvent({ type: 'done', reason: 'aborted' });
      if (contextLimit && res.promptTokens && res.promptTokens >= contextLimit * 0.95 && !warned) {
        warned = true;
        onEvent({ type: 'context-full', used: res.promptTokens, limit: contextLimit });
      }
      const calls = res.toolCalls.filter((c) => c.name);
      history.push({ role: 'assistant', content: res.content, toolCalls: calls.length ? calls : undefined });
      onEvent({ type: 'assistant', content: res.content, reasoning: res.reasoning, toolCalls: calls });
      if (!calls.length) {
        // Small models often announce the next step ("I'll go to…") or tell the
        // user to click an element themselves, and stop. Nudge once.
        if (!nudged && step < maxSteps - 1 && (announcesAction(res.content) || delegatesAction(res.content))) {
          nudged = true;
          history.push({
            role: 'user',
            content: delegatesAction(res.content)
              ? 'You told me to operate an element myself, but I cannot see the [numbers] and expect you to do it. If my request needs that step, call the tool now. If not, give the final answer without element numbers.'
              : 'You described a next step but did not call a tool, so nothing happened. If the task is not finished, call the tool now. If it is finished, give the final answer.',
          });
          continue;
        }
        return onEvent({ type: 'done', reason: 'answer' });
      }
      for (const call of calls) {
        if (signal.aborted) {
          history.push({ role: 'tool', toolCallId: call.id, name: call.name, content: 'Cancelled by user.' });
          continue;
        }
        onEvent({ type: 'tool-start', call });
        const output = await executeTool(call.name, call.arguments, ctx);
        history.push({ role: 'tool', toolCallId: call.id, name: call.name, content: output.text, images: output.images });
        onEvent({ type: 'tool-end', call, output });
      }
    }
    onEvent({ type: 'done', reason: 'max-steps' });
  } catch (e) {
    if (signal.aborted) return onEvent({ type: 'done', reason: 'aborted' });
    onEvent({ type: 'done', reason: 'error', error: (e as Error).message });
  }
}

