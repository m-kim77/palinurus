import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnthropicClient, parseAnthropicStream } from '../../src/lib/providers/anthropic';
import { OllamaClient, parseOllamaStream } from '../../src/lib/providers/ollama';
import { OpenAIClient, parseOpenAIStream } from '../../src/lib/providers/openai';
import { CHAT_TIMEOUT_MS, STREAM_IDLE_TIMEOUT_MS, ThinkStreamSplitter, withIdleFetch } from '../../src/lib/providers/util';
import { LLMError, type ChatDelta, type LLMClient } from '../../src/lib/providers/types';
import type { ToolContext } from '../../src/lib/agent/tools';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
  tabs: { onCreated: { addListener: () => {} } },
});
const { chatWithRetry, runAgent } = await import('../../src/lib/agent/agent');

/** Turns a string into a ReadableStream sliced at arbitrary byte sizes (including mid-UTF-8). */
function chunkedStream(text: string, chunkSizes: number[]): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let pos = 0;
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pos >= bytes.length) {
        controller.close();
        return;
      }
      const size = chunkSizes[i % chunkSizes.length];
      i += 1;
      controller.enqueue(bytes.subarray(pos, pos + size));
      pos += size;
    },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ThinkStreamSplitter', () => {
  it('separates <think>…</think> even when tags are split across chunk boundaries', () => {
    const deltas: ChatDelta[] = [];
    const s = new ThinkStreamSplitter((d) => deltas.push(d));
    for (const part of ['<th', 'ink>생각 ', '중', '</th', 'ink>최종 ', '답변']) s.push(part);
    s.flush();
    expect(deltas.map((d) => d.reasoning ?? '').join('')).toBe('생각 중');
    expect(deltas.map((d) => d.text ?? '').join('')).toBe('최종 답변');
  });

  it('handles stray closing </think> without an opening tag', () => {
    const deltas: ChatDelta[] = [];
    const s = new ThinkStreamSplitter((d) => deltas.push(d));
    for (const part of ['앞 생각', '</t', 'hink>답']) s.push(part);
    s.flush();
    expect(deltas.map((d) => d.text ?? '').join('')).toContain('답');
    expect(deltas.map((d) => (d.text ?? '') + (d.reasoning ?? '')).join('')).not.toContain('</think>');
  });
});

describe('parseOpenAIStream', () => {
  it('merges text, reasoning, <think> tags, split tool_calls and usage across tiny arbitrary byte chunks', async () => {
    const sse = [
      ': keep-alive',
      'data: {"model":"qwen3","choices":[{"delta":{"reasoning_content":"먼저 "}}]}',
      'data: {"choices":[{"delta":{"reasoning":"확인"}}]}',
      'data: {"choices":[{"delta":{"content":"<thi"}}]}',
      'data: {"choices":[{"delta":{"content":"nk>추가 생각</thi"}}]}',
      'data: {"choices":[{"delta":{"content":"nk>안녕 "}}]}',
      'data: {"choices":[{"delta":{"content":"세상"}}]}',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"cl","arguments":"{\\"ref\\":"}}]}}]}',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"ick","arguments":" 7}"}}]}}]}',
      'data: {"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":35}}',
      'data: [DONE]',
      '',
    ].join('\n');

    const deltas: ChatDelta[] = [];
    const { result, model } = await parseOpenAIStream(chunkedStream(sse, [3, 1, 7, 2, 11]), (d) => deltas.push(d));
    expect(model).toBe('qwen3');
    expect(result.content).toBe('안녕 세상');
    expect(result.reasoning).toBe('먼저 확인');
    expect(result.toolCalls).toEqual([{ id: 'c1', name: 'click', arguments: { ref: 7 } }]);
    expect(result.promptTokens).toBe(120);
    expect(result.outputTokens).toBe(35);
    expect(result.ttftMs).toBeTypeOf('number');
    expect(deltas.map((d) => d.text ?? '').join('')).toBe('안녕 세상');
    expect(deltas.map((d) => d.reasoning ?? '').join('')).toContain('추가 생각');
  });

  it('throws stream ended early when EOF arrives mid-tool-arguments without [DONE] or finish_reason', async () => {
    const truncated = [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"click","arguments":"{\\"ref\\":"}}]}}]}',
      '',
    ].join('\n');
    await expect(parseOpenAIStream(chunkedStream(truncated, [10]))).rejects.toThrow(/stream ended early/i);
  });

  it('parses multi-line SSE data events and merges tool_calls fragments without index', async () => {
    const sse = [
      'data: {"choices":[{"delta":',
      'data: {"tool_calls":[{"id":"c1","function":{"name":"cl","arguments":"{\\"re"}}]}}]}',
      '',
      'data: {"choices":[{"delta":{"tool_calls":[{"function":{"name":"ick","arguments":"f\\": 5}"}}]}}]}',
      '',
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"c1","function":{"arguments":""}}]}}]}',
      '',
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"c2","function":{"name":"wait","arguments":"{\\"seconds\\":1}"}}]},"finish_reason":"tool_calls"}]}',
      '',
    ].join('\n');
    const { result } = await parseOpenAIStream(chunkedStream(sse, [7, 13]));
    expect(result.toolCalls).toEqual([
      { id: 'c1', name: 'click', arguments: { ref: 5 } },
      { id: 'c2', name: 'wait', arguments: { seconds: 1 } },
    ]);
  });
});

describe('parseOllamaStream', () => {
  it('parses NDJSON split across arbitrary chunks and extracts eval_count / eval_duration', async () => {
    const ndjson = [
      JSON.stringify({ message: { role: 'assistant', thinking: '고민', content: '' }, done: false }),
      JSON.stringify({ message: { role: 'assistant', content: '결과는 ' }, done: false }),
      JSON.stringify({ message: { role: 'assistant', content: '완료' }, done: false }),
      JSON.stringify({
        message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'get_page', arguments: {} } }] },
        done: true,
        prompt_eval_count: 500,
        eval_count: 40,
        eval_duration: 2_000_000_000,
      }),
      '',
    ].join('\n');

    const deltas: ChatDelta[] = [];
    const res = await parseOllamaStream(chunkedStream(ndjson, [2, 5, 1, 9]), (d) => deltas.push(d));
    expect(res.content).toBe('결과는 완료');
    expect(res.reasoning).toBe('고민');
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0].name).toBe('get_page');
    expect(res.promptTokens).toBe(500);
    expect(res.outputTokens).toBe(40);
    expect(res.evalMs).toBe(2000);
    expect(deltas.map((d) => d.text ?? '').join('')).toBe('결과는 완료');
    expect(deltas.map((d) => d.reasoning ?? '').join('')).toBe('고민');
  });

  it('throws stream ended early when NDJSON ends without done:true', async () => {
    const ndjson = `${JSON.stringify({ message: { role: 'assistant', content: 'partial' }, done: false })}\n`;
    await expect(parseOllamaStream(chunkedStream(ndjson, [8]))).rejects.toThrow(/stream ended early/i);
  });
});

describe('parseAnthropicStream', () => {
  it('parses thinking_delta, text_delta, input_json_delta and usage across arbitrary chunks', async () => {
    const sse = [
      'event: message_start',
      'data: {"type":"message_start","message":{"usage":{"input_tokens":80,"cache_read_input_tokens":20}}}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"분석 중"}}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"클릭합니다"}}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"tu_1","name":"click","input":{}}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"ref\\":"}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"3}"}}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":27}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
    ].join('\n');

    const deltas: ChatDelta[] = [];
    const res = await parseAnthropicStream(chunkedStream(sse, [4, 2, 13, 1]), (d) => deltas.push(d));
    expect(res.reasoning).toBe('분석 중');
    expect(res.content).toBe('클릭합니다');
    expect(res.toolCalls).toEqual([{ id: 'tu_1', name: 'click', arguments: { ref: 3 } }]);
    expect(res.promptTokens).toBe(100);
    expect(res.outputTokens).toBe(27);
    expect(deltas.map((d) => d.text ?? '').join('')).toBe('클릭합니다');
    expect(deltas.map((d) => d.reasoning ?? '').join('')).toBe('분석 중');
  });

  it('throws refusal error on stop_reason=refusal', async () => {
    const sse = 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"refusal"}}\n\n';
    await expect(parseAnthropicStream(chunkedStream(sse, [5]))).rejects.toThrow(/declined|거절/);
  });

  it('throws stream ended early without message_stop and supports multi-line SSE data events', async () => {
    const truncated = [
      'event: content_block_start',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu_1","name":"click","input":{}}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"ref\\":"}}',
      '',
    ].join('\n');
    await expect(parseAnthropicStream(chunkedStream(truncated, [9]))).rejects.toThrow(/stream ended early/i);

    const multiline = [
      'event: content_block_start',
      'data: {"type":"content_block_start","index":0,',
      'data: "content_block":{"type":"text","text":""}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,',
      'data: "delta":{"type":"text_delta","text":"hello"}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
    ].join('\n');
    const res = await parseAnthropicStream(chunkedStream(multiline, [6]));
    expect(res.content).toBe('hello');
  });
});

describe('chatWithRetry on early stream EOF', () => {
  it('retries once when the stream throws LLMError("stream ended early")', async () => {
    vi.useFakeTimers();
    try {
      let tries = 0;
      const client: LLMClient = {
        async listModels() {
          return [];
        },
        async chat() {
          tries += 1;
          if (tries === 1) throw new LLMError('stream ended early');
          return { content: 'recovered', toolCalls: [] };
        },
      };
      const p = chatWithRetry(client, [], [], new AbortController().signal);
      await vi.advanceTimersByTimeAsync(2100);
      const res = await p;
      expect(tries).toBe(2);
      expect(res.content).toBe('recovered');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('streaming fallbacks', () => {
  it('OpenAIClient falls back when server returns application/json despite stream:true', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: 'json fallback' } }], usage: { prompt_tokens: 10, completion_tokens: 4 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );
    const client = new OpenAIClient({ id: 'o1', name: 'OpenAI', kind: 'openai', baseUrl: 'https://example.invalid/v1', model: 'm1' });
    const res = await client.chat([{ role: 'user', content: 'hi' }], [], undefined, () => {});
    expect(res.content).toBe('json fallback');
    expect(res.outputTokens).toBe(4);
  });

  it('OpenAIClient drops stream_options and falls back to stream:false on HTTP 400', async () => {
    const bodies: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        const b = JSON.parse(String(init?.body));
        bodies.push(b);
        if (b.stream_options) return new Response(JSON.stringify({ error: { message: 'unknown field stream_options' } }), { status: 400 });
        if (b.stream) return new Response(JSON.stringify({ error: { message: 'stream is not supported' } }), { status: 400 });
        return new Response(JSON.stringify({ choices: [{ message: { content: 'non-stream ok' } }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );
    const client = new OpenAIClient({ id: 'o2', name: 'OpenAI', kind: 'openai', baseUrl: 'https://fallback-test.invalid/v1', model: 'm2' });
    const res = await client.chat([{ role: 'user', content: 'hi' }], [], undefined, () => {});
    expect(res.content).toBe('non-stream ok');
    expect(bodies).toHaveLength(3);
    expect(bodies[0].stream).toBe(true);
    expect(bodies[0].stream_options).toBeDefined();
    expect(bodies[1].stream_options).toBeUndefined();
    expect(bodies[2].stream).toBe(false);
  });

  it('OllamaClient falls back to stream:false when stream is rejected', async () => {
    const bodies: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        const b = JSON.parse(String(init?.body));
        bodies.push(b);
        if (b.stream) return new Response(JSON.stringify({ error: 'stream not supported' }), { status: 400 });
        return new Response(JSON.stringify({ message: { content: 'ollama ok' }, eval_count: 5 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );
    const client = new OllamaClient({ id: 'ol1', name: 'Ollama', kind: 'ollama', baseUrl: 'http://localhost:11434', model: 'qwen3' });
    const res = await client.chat([{ role: 'user', content: 'hi' }], [], undefined, () => {});
    expect(res.content).toBe('ollama ok');
    expect(res.outputTokens).toBe(5);
    expect(bodies.map((b) => b.stream)).toEqual([true, false]);
  });

  it('AnthropicClient falls back when server returns JSON or rejects stream', async () => {
    const bodies: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        const b = JSON.parse(String(init?.body));
        bodies.push(b);
        if (b.stream) return new Response(JSON.stringify({ error: { message: 'stream parameter unsupported' } }), { status: 400 });
        return new Response(JSON.stringify({ content: [{ type: 'text', text: 'claude ok' }], usage: { input_tokens: 12, output_tokens: 6 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );
    const client = new AnthropicClient({ id: 'a1', name: 'Claude', kind: 'anthropic', baseUrl: 'https://anthropic-fallback.invalid', model: 'claude-test' });
    const res = await client.chat([{ role: 'user', content: 'hi' }], [], undefined, () => {});
    expect(res.content).toBe('claude ok');
    expect(res.promptTokens).toBe(12);
    expect(res.outputTokens).toBe(6);
    expect(bodies.map((b) => !!b.stream)).toEqual([true, false]);
  });

  it('AnthropicClient and OllamaClient fall back when server returns 200 application/json', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ content: [{ type: 'text', text: 'claude json' }], usage: { input_tokens: 9, output_tokens: 3 } }, null, 2), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );
    const aClient = new AnthropicClient({ id: 'a2', name: 'Claude', kind: 'anthropic', baseUrl: 'https://anthropic-json.invalid', model: 'claude-json' });
    const aRes = await aClient.chat([{ role: 'user', content: 'hi' }], [], undefined, () => {});
    expect(aRes.content).toBe('claude json');
    expect(aRes.outputTokens).toBe(3);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ message: { content: 'pretty ollama' }, eval_count: 7, eval_duration: 1_000_000_000 }, null, 2) + '\n', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );
    const oClient = new OllamaClient({ id: 'ol2', name: 'Ollama', kind: 'ollama', baseUrl: 'http://localhost:11434', model: 'qwen3' });
    const oRes = await oClient.chat([{ role: 'user', content: 'hi' }], [], undefined, () => {});
    expect(oRes.content).toBe('pretty ollama');
    expect(oRes.outputTokens).toBe(7);
    expect(oRes.evalMs).toBe(1000);
  });
});

describe('withIdleFetch', () => {
  it('resets the timeout as bytes arrive and times out only when idle', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            for (const part of ['a', 'b', 'c']) {
              await new Promise((r) => setTimeout(r, 25));
              controller.enqueue(new TextEncoder().encode(part));
            }
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      }),
    );
    // Total ~75ms > 50ms idle timeout, but each chunk arrives within 25ms, so it succeeds.
    const out = await withIdleFetch('https://idle-ok.invalid', { timeoutMs: 50 }, async (res, touch) => {
      const reader = res.body!.getReader();
      let acc = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (value) {
          touch();
          acc += new TextDecoder().decode(value);
        }
        if (done) break;
      }
      return acc;
    });
    expect(out).toBe('abc');
  });

  it('aborts with timeout error when no bytes arrive within idle timeout', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((_url, init) => {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        });
      }),
    );
    await expect(withIdleFetch('https://stalled.invalid', { timeoutMs: 30 }, async (res) => res.text())).rejects.toThrow(/Timed out|시간 초과/);
  });

  it('uses 15m before first byte / non-streaming and 120s idle after first byte', async () => {
    expect(CHAT_TIMEOUT_MS).toBe(15 * 60 * 1000);
    expect(STREAM_IDLE_TIMEOUT_MS).toBe(120_000);

    // Wait 60ms (> idleTimeoutMs=30ms, < timeoutMs=200ms) before first byte, then stall 80ms after first byte -> times out on idle!
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        await new Promise((r) => setTimeout(r, 60));
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('first'));
            init?.signal?.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')));
          },
        });
        return new Response(stream, { status: 200 });
      }),
    );
    await expect(
      withIdleFetch('https://split-timeout.invalid', { timeoutMs: 250, idleTimeoutMs: 30 }, async (res, touch) => {
        const reader = res.body!.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (value) touch();
          if (done) break;
        }
        return 'done';
      }),
    ).rejects.toThrow(/Timed out|시간 초과/);
  });
});

describe('runAgent streaming abort', () => {
  it('emits delta events and does not push partial response to history when aborted', async () => {
    const ctrl = new AbortController();
    const client: LLMClient = {
      async listModels() {
        return [];
      },
      async chat(_msgs, _tools, signal, onDelta) {
        onDelta?.({ text: 'partial...' });
        ctrl.abort();
        if (signal?.aborted) throw new Error('Aborted');
        return { content: 'partial...', toolCalls: [] };
      },
    };
    const history: any[] = [{ role: 'user', content: 'hello' }];
    const events: any[] = [];
    await runAgent({
      client,
      ctx: { browser: {} as any, folders: [], vision: false, signal: ctrl.signal } as ToolContext,
      history,
      signal: ctrl.signal,
      onEvent: (e) => events.push(e),
    });
    expect(events.some((e) => e.type === 'delta' && e.text === 'partial...')).toBe(true);
    expect(events.at(-1)).toEqual({ type: 'done', reason: 'aborted' });
    expect(history).toHaveLength(1);
  });
});
