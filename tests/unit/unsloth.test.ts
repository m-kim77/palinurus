import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenAIClient, parseModelList } from '../../src/lib/providers/openai';
import { errorText } from '../../src/lib/providers/util';

// What Unsloth Studio does (its FastAPI app, read from the installed package): /v1/models lists
// every downloaded model with a `loaded` flag, plus speech/TTS/media models with a `task`;
// /v1/* errors come in the OpenAI envelope. Before a model is loaded, chat answers 400 "No model
// loaded…"; naming a model other than the loaded one (with "Switch model by request" off, the
// default) answers 404 {code: "model_not_found", param: "model"}; an omitted model means the
// loaded one, and the reply names it.

afterEach(() => vi.unstubAllGlobals());

function unslothServer(loaded: string | null, opts: { residentFails?: { status: number; message: string } } = {}) {
  const calls: any[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    const error = (status: number, message: string, type: string, code: string | null = null, param: string | null = null) =>
      json(status, { error: { message, type, param, code } });
    if (url.endsWith('/models')) {
      return json(200, {
        data: [
          { id: 'openai/whisper-large-v3', task: 'automatic-speech-recognition', loaded: false },
          { id: 'DavidAU/Qwen3.8-27B-Ultimate-GGUF', loaded: loaded === 'DavidAU/Qwen3.8-27B-Ultimate-GGUF' },
          { id: 'Qwen/Qwen3-TTS', task: 'text-to-speech', loaded: false },
          { id: 'Lightricks/LTX-Video', task: 'text-to-video', loaded: false },
          { id: 'unsloth/Qwen3.8-Flash-Next-GGUF', loaded: false },
        ],
      });
    }
    const body = JSON.parse(String(init.body));
    calls.push(body);
    if (!loaded)
      return error(400, 'No model loaded. Call POST /inference/load first. Or enable Model auto-switch (Settings > API) to load a requested model automatically.', 'invalid_request_error');
    if (body.model && body.model !== loaded)
      return error(404, `The model '${body.model}' is downloaded but not loaded, and 'Switch model by request' is off, so this server can only serve the loaded model.`, 'not_found_error', 'model_not_found', 'model');
    if (opts.residentFails) return error(opts.residentFails.status, opts.residentFails.message, 'server_error');
    return json(200, { model: loaded, choices: [{ message: { role: 'assistant', content: '안녕' } }] });
  });
  return calls;
}

const cfg = (model: string) => ({ id: 'u', name: 'Unsloth', kind: 'openai' as const, baseUrl: 'http://localhost:8888/v1', apiKey: 'sk-unsloth-test', model });

describe('Unsloth Studio', () => {
  it('lists chat models only, the loaded one first', async () => {
    unslothServer('DavidAU/Qwen3.8-27B-Ultimate-GGUF');
    expect(await new OpenAIClient(cfg('')).listModels()).toEqual(['DavidAU/Qwen3.8-27B-Ultimate-GGUF', 'unsloth/Qwen3.8-Flash-Next-GGUF']);
    // Other servers: no flags, plain code-point order as before (upper case first).
    expect(parseModelList({ data: [{ id: 'b' }, { id: 'a' }, { id: 'B' }] })).toEqual(['B', 'a', 'b']);
    expect(parseModelList({ data: [{ id: 'x', task: 'text-generation' }, { id: 'y', task: 'image-text-to-text' }] })).toEqual(['x', 'y']);
  });

  it('falls back to the loaded model, says which answered, and skips the 404 next time', async () => {
    const calls = unslothServer('DavidAU/Qwen3.8-27B-Ultimate-GGUF');
    const client = new OpenAIClient(cfg('unsloth/Qwen3.8-Flash-Next-GGUF'));
    const res = await client.chat([{ role: 'user', content: 'hi' }], []);
    expect(res.content).toBe('안녕');
    expect(res.servedModel).toBe('DavidAU/Qwen3.8-27B-Ultimate-GGUF');
    expect(calls.map((c) => c.model)).toEqual(['unsloth/Qwen3.8-Flash-Next-GGUF', undefined]);
    await client.chat([{ role: 'user', content: 'again' }], []);
    expect(calls.map((c) => c.model)).toEqual(['unsloth/Qwen3.8-Flash-Next-GGUF', undefined, undefined]);
  });

  it("keeps the loaded model's own error when the fallback fails too", async () => {
    unslothServer('DavidAU/Qwen3.8-27B-Ultimate-GGUF', { residentFails: { status: 503, message: 'A preview is loading a model. Please retry shortly.' } });
    const err = await new OpenAIClient(cfg('someone/Other-GGUF')).chat([{ role: 'user', content: 'hi' }], []).catch((e) => e);
    expect(err.status).toBe(503); // still retried by the agent as transient
    expect(err.message).toContain('A preview is loading a model');
  });

  it('says what to do when no model is loaded', async () => {
    unslothServer(null);
    await expect(new OpenAIClient(cfg('x')).chat([{ role: 'user', content: 'hi' }], [])).rejects.toThrow(/Load one|Load 하세요/);
  });

  it("does not fall back on vLLM's unknown model (a typo or a missing LoRA must stay an error)", async () => {
    const calls: any[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      calls.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ object: 'error', message: 'The model `my-lora` does not exist.', type: 'NotFoundError', param: null, code: 404 }), { status: 404 });
    });
    await expect(new OpenAIClient({ ...cfg('my-lora'), baseUrl: 'http://localhost:8000/v1' }).chat([{ role: 'user', content: 'hi' }], [])).rejects.toThrow(/does not exist/);
    expect(calls).toHaveLength(1);
  });

  it('reads error bodies', () => {
    expect(errorText({ error: { message: 'boom', code: 'model_not_found' } })).toBe('boom');
    expect(errorText({ detail: 'Model not found' })).toBe('Model not found');
    expect(errorText({ detail: [{ msg: 'field required' }, { msg: 'bad value' }] })).toBe('field required; bad value');
    expect(errorText({ error: 'plain' })).toBe('plain');
    expect(errorText({ object: 'error', message: 'The model `x` does not exist.', code: 404 })).toBe('The model `x` does not exist.');
    expect(errorText('text')).toBeUndefined();
  });
});
