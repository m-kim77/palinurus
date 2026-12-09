import { describe, expect, it, vi } from 'vitest';
import type { ChatMessage, ChatResult, LLMClient } from '../../src/lib/providers/types';
import { setLang } from '../../src/lib/i18n';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, attach: async () => {}, sendCommand: async () => ({}) },
  tabs: { onCreated: { addListener: () => {} } },
});

const { runAgent } = await import('../../src/lib/agent/agent');
const { FatalPageError } = await import('../../src/lib/browser/actions');

setLang('en');

/** A model that answers with the given replies in order. */
function scripted(replies: ChatResult[]): LLMClient & { seen: ChatMessage[][] } {
  const seen: ChatMessage[][] = [];
  return {
    seen,
    async listModels() {
      return [];
    },
    async chat(messages) {
      seen.push(messages);
      const next = replies.shift();
      if (!next) throw new Error('no more replies');
      return next;
    },
  };
}

/** A page that records every call that reaches it. */
function fakeBrowser(opts: { fatal?: boolean } = {}) {
  const calls: string[] = [];
  const page = new Proxy(
    { tabId: 1 },
    {
      get(target, prop) {
        if (prop in target) return (target as Record<string | symbol, unknown>)[prop];
        if (prop === 'then') return undefined;
        return async () => {
          calls.push(String(prop));
          if (opts.fatal) throw new FatalPageError('The target tab was closed.');
          if (prop === 'snapshotText') return '<page_snapshot>\nURL: https://example.com/\n</page_snapshot>';
          if (prop === 'tab') return { id: 1, url: 'https://example.com/' };
          return '';
        };
      },
    },
  );
  return { page, calls };
}

async function run(client: LLMClient, browser: unknown) {
  const history: ChatMessage[] = [{ role: 'user', content: 'go' }];
  const events: any[] = [];
  await runAgent({ client, ctx: { browser: browser as never, folders: [], vision: false }, history, stream: false, signal: new AbortController().signal, onEvent: (e) => events.push(e) });
  return { history, events, done: events.at(-1) };
}

const toolResults = (history: ChatMessage[]) => history.filter((m): m is Extract<ChatMessage, { role: 'tool' }> => m.role === 'tool');

describe('a fatal tool result answers every call of the turn (H4)', () => {
  const turn = (first: string): ChatResult => ({
    content: '',
    toolCalls: [
      { id: 'a', name: first, arguments: first === 'scroll' ? { direction: 'down' } : {} },
      { id: 'b', name: 'scroll', arguments: { direction: 'down' } },
      { id: 'c', name: 'get_page', arguments: {} },
    ],
  });

  it('records "not run" for the calls after the fatal one, so no tool_use id is left without a result', async () => {
    const { page } = fakeBrowser({ fatal: true });
    const { history, done } = await run(scripted([turn('scroll')]), page);
    expect(done).toMatchObject({ type: 'done', reason: 'error' });
    expect(done.error).toMatch(/tab was closed/);
    const results = toolResults(history);
    expect(results.map((m) => m.toolCallId)).toEqual(['a', 'b', 'c']);
    expect(results[0].content).toMatch(/tab was closed/);
    expect(results[1].content).toBe('Not run: the run stopped.');
    expect(results[2].content).toBe('Not run: the run stopped.');
  });

  it('also answers the turn when a tool throws instead of returning an error', async () => {
    const { page } = fakeBrowser({ fatal: true });
    // get_page's snapshot error is thrown out of executeTool rather than returned.
    const { history, done } = await run(scripted([turn('get_page')]), page);
    expect(done).toMatchObject({ type: 'done', reason: 'error' });
    expect(done.error).toMatch(/tab was closed/);
    const results = toolResults(history);
    expect(results.map((m) => m.toolCallId)).toEqual(['a', 'b', 'c']);
    expect(results.slice(1).map((m) => m.content)).toEqual(['Not run: the run stopped.', 'Not run: the run stopped.']);
  });
});

describe('cut-off model output is never acted on (M3)', () => {
  it('answers each call of a truncated reply with an error instead of running it', async () => {
    const client = scripted([
      {
        content: '',
        truncated: true,
        toolCalls: [
          { id: 't1', name: 'click', arguments: { ref: 3 } },
          { id: 't2', name: 'type', arguments: { ref: 4 } },
        ],
      },
      { content: 'Done.', toolCalls: [] },
    ]);
    const { page, calls } = fakeBrowser();
    const { history, events, done } = await run(client, page);
    expect(calls).toEqual([]);
    const results = toolResults(history);
    expect(results.map((m) => m.toolCallId)).toEqual(['t1', 't2']);
    for (const r of results) expect(r.content).toMatch(/cut off.*output limit.*shorter/i);
    const ended = events.filter((e) => e.type === 'tool-end');
    expect(ended.map((e) => e.output.error)).toEqual([true, true]);
    expect(done).toMatchObject({ type: 'done', reason: 'answer' });
  });

  it('does not run a call whose arguments could not be parsed', async () => {
    const client = scripted([
      { content: '', toolCalls: [{ id: 'r1', name: 'click', arguments: { _raw: '{"ref": 3, "dou' } }] },
      { content: 'Done.', toolCalls: [] },
    ]);
    const { page, calls } = fakeBrowser();
    const { history } = await run(client, page);
    expect(calls).toEqual([]);
    const [r] = toolResults(history);
    expect(r.toolCallId).toBe('r1');
    expect(r.content).toMatch(/not valid JSON/i);
  });

  it('marks a truncated plain answer as cut off', async () => {
    const client = scripted([{ content: 'The three cheapest flights are', toolCalls: [], truncated: true }]);
    const { page } = fakeBrowser();
    const { history, events, done } = await run(client, page);
    const answer = events.find((e) => e.type === 'assistant');
    expect(answer.content).toMatch(/^The three cheapest flights are\s*…?\s*\(cut off/);
    expect(history.at(-1)).toMatchObject({ role: 'assistant', content: answer.content });
    expect(done).toMatchObject({ type: 'done', reason: 'answer' });
  });
});
