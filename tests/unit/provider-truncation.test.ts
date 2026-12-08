import { describe, expect, it } from 'vitest';
import { parseAnthropicResponse, parseAnthropicStream } from '../../src/lib/providers/anthropic';
import { parseOllamaResponse, parseOllamaStream } from '../../src/lib/providers/ollama';
import { parseOpenAIResponse, parseOpenAIStream } from '../../src/lib/providers/openai';

function streamOf(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

const sse = (events: object[]) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');

describe('truncated output is flagged (M3)', () => {
  it('Anthropic: stop_reason max_tokens, streamed or not', async () => {
    expect(parseAnthropicResponse({ content: [{ type: 'text', text: 'Half' }], stop_reason: 'max_tokens' }).truncated).toBe(true);
    expect(parseAnthropicResponse({ content: [{ type: 'text', text: 'All' }], stop_reason: 'end_turn' }).truncated).toBeFalsy();
    const body = (stop: string) =>
      streamOf(
        sse([
          { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu', name: 'click', input: {} } },
          { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"ref": 3, "dou' } },
          { type: 'message_delta', delta: { stop_reason: stop } },
          { type: 'message_stop' },
        ]),
      );
    expect((await parseAnthropicStream(body('max_tokens'))).truncated).toBe(true);
    expect((await parseAnthropicStream(body('tool_use'))).truncated).toBeFalsy();
  });

  it('OpenAI: finish_reason length, streamed or not', async () => {
    expect(parseOpenAIResponse({ choices: [{ message: { content: 'Half' }, finish_reason: 'length' }] }).truncated).toBe(true);
    expect(parseOpenAIResponse({ choices: [{ message: { content: 'All' }, finish_reason: 'stop' }] }).truncated).toBeFalsy();
    const body = (finish: string) =>
      streamOf(
        sse([
          { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'click', arguments: '{"ref": 3, "dou' } }] } }] },
          { choices: [{ index: 0, delta: {}, finish_reason: finish }] },
        ]) + 'data: [DONE]\n\n',
      );
    expect((await parseOpenAIStream(body('length'))).result.truncated).toBe(true);
    expect((await parseOpenAIStream(body('tool_calls'))).result.truncated).toBeFalsy();
  });

  it('Ollama: done_reason length, streamed or not', async () => {
    expect(parseOllamaResponse({ message: { content: 'Half' }, done: true, done_reason: 'length' }).truncated).toBe(true);
    expect(parseOllamaResponse({ message: { content: 'All' }, done: true, done_reason: 'stop' }).truncated).toBeFalsy();
    const body = (reason: string) => streamOf(`${JSON.stringify({ message: { content: 'Half' } })}\n${JSON.stringify({ message: { content: '' }, done: true, done_reason: reason })}\n`);
    expect((await parseOllamaStream(body('length'))).truncated).toBe(true);
    expect((await parseOllamaStream(body('stop'))).truncated).toBeFalsy();
  });
});
