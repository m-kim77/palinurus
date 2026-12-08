import { afterEach, describe, expect, it, vi } from 'vitest';
import { OllamaClient } from '../../src/lib/providers/ollama';
import { parseOpenAIStream } from '../../src/lib/providers/openai';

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

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('OpenAI streamed tool calls that share an index (M2)', () => {
  it('keeps parallel calls apart when a server sends them all with index 0 but distinct ids', async () => {
    const body = streamOf(
      sse([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'click', arguments: '' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"ref": 3}' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c2', function: { name: 'type', arguments: '{"ref": 4,' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ' "text": "hi"}' } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      ]) + 'data: [DONE]\n\n',
    );
    const { result } = await parseOpenAIStream(body);
    expect(result.toolCalls).toEqual([
      { id: 'c1', name: 'click', arguments: { ref: 3 } },
      { id: 'c2', name: 'type', arguments: { ref: 4, text: 'hi' } },
    ]);
  });

  it('still merges spec-compliant fragments, including servers that repeat the id', async () => {
    const body = streamOf(
      sse([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'cl', arguments: '{"ref":' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'ick', arguments: ' 3}' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 1, id: 'c2', function: { name: 'scroll', arguments: '{}' } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      ]) + 'data: [DONE]\n\n',
    );
    const { result } = await parseOpenAIStream(body);
    expect(result.toolCalls).toEqual([
      { id: 'c1', name: 'click', arguments: { ref: 3 } },
      { id: 'c2', name: 'scroll', arguments: {} },
    ]);
  });
});

describe('Ollama retries only on a refused option (M1)', () => {
  const client = () => new OllamaClient({ id: 'o', name: 'Ollama', kind: 'ollama', baseUrl: 'http://localhost:11434', model: 'qwen3', thinking: 'high' });

  it('does not re-send the request non-streamed when the stream drops', async () => {
    const bodies: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)));
        return new Response(streamOf(`${JSON.stringify({ message: { content: 'Hal' } })}\n`), { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } });
      }),
    );
    await expect(client().chat([{ role: 'user', content: 'hi' }], [], undefined, () => {})).rejects.toThrow(/stream ended early/);
    expect(bodies).toHaveLength(1);
  });

  it('still drops think when the server refuses it with a 400', async () => {
    const bodies: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const b = JSON.parse(String(init.body));
        bodies.push(b);
        if ('think' in b) return new Response(JSON.stringify({ error: '"qwen3" does not support thinking' }), { status: 400 });
        return new Response(JSON.stringify({ message: { content: 'ok' }, done: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }),
    );
    const r = await client().chat([{ role: 'user', content: 'hi' }], []);
    expect(r.content).toBe('ok');
    expect(bodies.map((b) => b.think)).toEqual(['high', true, undefined]);
  });
});
