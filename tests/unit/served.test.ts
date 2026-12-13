import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OllamaClient } from '../../src/lib/providers/ollama';
import { OpenAIClient, parseLMStudioLoaded, parseLoadedModels, parseUnslothLoaded } from '../../src/lib/providers/openai';
import { clearServedCache, pickServed, sameModel, syncAllServed, syncServedModel } from '../../src/lib/providers/served';
import type { ProviderConfig } from '../../src/lib/providers/types';
import { DEFAULT_SETTINGS, SETTINGS_KEY } from '../../src/lib/settings-store';

// The user loads a model in Unsloth Studio / LM Studio / Ollama; the saved connection still
// names an older one. Runs must use the loaded model, and the settings must show it.

let store: Record<string, unknown> = {};
beforeEach(() => {
  store = {};
  clearServedCache();
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async (k: string) => ({ [k]: store[k] }),
        set: async (o: Record<string, unknown>) => Object.assign(store, o),
      },
    },
  });
});
afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const unsloth: ProviderConfig = { id: 'u', name: 'Unsloth Studio', kind: 'openai', baseUrl: 'http://localhost:8888/v1', apiKey: 'sk-unsloth-test', model: 'DavidAU/Qwen3.8-27B-Ultimate-GGUF' };

function unslothModels(loaded: string | null) {
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/v1/models'))
      return json({
        data: [
          { id: 'openai/whisper-large-v3', task: 'automatic-speech-recognition', loaded: false },
          { id: 'DavidAU/Qwen3.8-27B-Ultimate-GGUF', loaded: loaded === 'DavidAU/Qwen3.8-27B-Ultimate-GGUF', status: { value: 'unloaded' } },
          { id: 'unsloth/Qwen3.8-Flash-Next-GGUF', loaded: loaded === 'unsloth/Qwen3.8-Flash-Next-GGUF' },
          { id: 'unsloth/Qwen3.8-Flash-Next-GGUF:Q4_K_M', loaded: loaded === 'unsloth/Qwen3.8-Flash-Next-GGUF' },
        ],
      });
    return json({ detail: 'Not Found' }, 404);
  });
}

describe('which model to use', () => {
  it('treats tags and quant pins as the same model', () => {
    expect(sameModel('qwen3', 'qwen3:latest')).toBe(true);
    expect(sameModel('unsloth/X-GGUF:Q4_K_M', 'unsloth/x-gguf')).toBe(true);
    expect(sameModel('qwen3:8b', 'qwen3:14b')).toBe(false);
    expect(sameModel('qwen3', 'qwen3.5')).toBe(false);
  });

  it('switches to the loaded model, keeps one that is loaded', () => {
    expect(pickServed({ kind: 'openai', model: 'a' }, { models: ['b', 'a'], loaded: ['b'] })).toBe('b');
    expect(pickServed({ kind: 'openai', model: 'b:Q4' }, { models: ['b', 'a'], loaded: ['b'] })).toBeNull();
    expect(pickServed({ kind: 'openai', model: '' }, { models: ['a', 'b'], loaded: null })).toBe('a');
  });

  it('with nothing loaded keeps the saved model unless the server does not have it', () => {
    // Unsloth / LM Studio with nothing loaded: keep (the chat says to load one).
    expect(pickServed({ kind: 'openai', model: 'gone' }, { models: ['a'], loaded: [] })).toBeNull();
    // llama.cpp / vLLM serve only what they list.
    expect(pickServed({ kind: 'openai', model: 'gone' }, { models: ['served'], loaded: null })).toBe('served');
    // Ollama loads any installed model on demand, but not one that is not installed.
    expect(pickServed({ kind: 'ollama', model: 'qwen3:8b' }, { models: ['qwen3:8b'], loaded: [] })).toBeNull();
    expect(pickServed({ kind: 'ollama', model: 'llama3' }, { models: ['qwen3:8b'], loaded: [] })).toBe('qwen3:8b');
  });
});

describe('what the servers say is loaded', () => {
  it('Unsloth Studio: the `loaded` flag', async () => {
    unslothModels('unsloth/Qwen3.8-Flash-Next-GGUF');
    const st = await new OpenAIClient(unsloth).modelStatus();
    expect(st.loaded).toEqual(['unsloth/Qwen3.8-Flash-Next-GGUF', 'unsloth/Qwen3.8-Flash-Next-GGUF:Q4_K_M']);
    expect(st.models[0]).toBe('unsloth/Qwen3.8-Flash-Next-GGUF');
    expect(parseLoadedModels({ data: [{ id: 'x' }] })).toBeNull();
  });

  it('Unsloth Studio: asks /api/inference/loaded-models, which answers without scanning the disk', async () => {
    const seen: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      seen.push(`${url} ${(init.headers as Record<string, string>).Authorization}`);
      if (url === 'http://localhost:8888/api/inference/loaded-models') return json({ object: 'list', data: [{ id: 'unsloth/Qwen3.8-Flash-Next-GGUF', quant: 'Q4_K_M', loaded: true }] });
      // The catalog scan of every model folder did not finish in time.
      throw new DOMException('The operation was aborted.', 'AbortError');
    });
    const st = await new OpenAIClient(unsloth).modelStatus();
    expect(st).toEqual({ models: ['unsloth/Qwen3.8-Flash-Next-GGUF'], loaded: ['unsloth/Qwen3.8-Flash-Next-GGUF'] });
    expect(seen).toContain('http://localhost:8888/api/inference/loaded-models Bearer sk-unsloth-test');
    expect(parseUnslothLoaded({ data: [{ id: 'a' }, { id: 'tts', task: 'text-to-speech' }] })).toEqual(['a']);
  });

  it('Unsloth Studio: the in-memory answer wins over the catalog flags', async () => {
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/api/inference/loaded-models')) return json({ data: [{ id: 'unsloth/Qwen3.8-Flash-Next-GGUF', loaded: true }] });
      return json({ data: [{ id: 'DavidAU/Qwen3.8-27B-Ultimate-GGUF', loaded: false }, { id: 'unsloth/Qwen3.8-Flash-Next-GGUF', loaded: false }] });
    });
    store[SETTINGS_KEY] = { ...DEFAULT_SETTINGS, providers: [unsloth] };
    expect((await syncServedModel(unsloth)).switched?.to).toBe('unsloth/Qwen3.8-Flash-Next-GGUF');
  });

  it('says why when neither answers', async () => {
    vi.stubGlobal('fetch', async () => json({ error: { message: 'Not authenticated' } }, 401));
    await expect(new OpenAIClient(unsloth).modelStatus()).rejects.toThrow(/401/);
  });

  it("LM Studio: its own API's `state`", async () => {
    vi.stubGlobal('fetch', async (url: string) => {
      if (url === 'http://localhost:1234/v1/models') return json({ data: [{ id: 'google/gemma-4-12b' }, { id: 'qwen/qwen3.8-flash' }, { id: 'text-embedding-nomic' }] });
      if (url === 'http://localhost:1234/api/v0/models')
        return json({
          data: [
            { id: 'google/gemma-4-12b', type: 'vlm', state: 'not-loaded' },
            { id: 'qwen/qwen3.8-flash', type: 'llm', state: 'loaded' },
            { id: 'text-embedding-nomic', type: 'embeddings', state: 'loaded' },
          ],
        });
      return json({}, 404);
    });
    const st = await new OpenAIClient({ ...unsloth, baseUrl: 'http://localhost:1234/v1', apiKey: undefined }).modelStatus();
    expect(st.loaded).toEqual(['qwen/qwen3.8-flash']);
    expect(parseLMStudioLoaded({ data: [{ id: 'x' }] })).toBeNull();
  });

  it('LM Studio: embedding models are not offered for chat', async () => {
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/v1/models')) return json({ data: [{ id: 'google/gemma-4-12b-qat' }, { id: 'text-embedding-nomic-embed-text-v1.5' }] });
      if (url.endsWith('/api/v0/models')) return json({ data: [{ id: 'google/gemma-4-12b-qat', type: 'vlm', state: 'not-loaded' }, { id: 'text-embedding-nomic-embed-text-v1.5', type: 'embeddings', state: 'not-loaded' }] });
      return json({}, 404);
    });
    const st = await new OpenAIClient({ ...unsloth, baseUrl: 'http://localhost:1234/v1', apiKey: undefined }).modelStatus();
    expect(st).toEqual({ models: ['google/gemma-4-12b-qat'], loaded: [] });
  });

  it('Ollama: /api/ps', async () => {
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/api/tags')) return json({ models: [{ name: 'llama3.1:8b' }, { name: 'qwen3:8b' }] });
      if (url.endsWith('/api/ps')) return json({ models: [{ name: 'qwen3:8b', model: 'qwen3:8b' }] });
      return json({}, 404);
    });
    const st = await new OllamaClient({ id: 'o', name: 'Ollama', kind: 'ollama', baseUrl: 'http://localhost:11434', model: '' }).modelStatus();
    expect(st).toEqual({ models: ['qwen3:8b', 'llama3.1:8b'], loaded: ['qwen3:8b'] });
  });
});

describe('following the loaded model', () => {
  it('points the saved connection at the loaded model and saves it', async () => {
    store[SETTINGS_KEY] = { ...DEFAULT_SETTINGS, providers: [{ ...unsloth, vision: true }], activeProviderId: 'u' };
    unslothModels('unsloth/Qwen3.8-Flash-Next-GGUF');
    const served = await syncServedModel({ ...unsloth, vision: true });
    expect(served.switched).toEqual({ from: 'DavidAU/Qwen3.8-27B-Ultimate-GGUF', to: 'unsloth/Qwen3.8-Flash-Next-GGUF' });
    expect(served.provider.model).toBe('unsloth/Qwen3.8-Flash-Next-GGUF');
    const saved = (store[SETTINGS_KEY] as typeof DEFAULT_SETTINGS).providers[0];
    expect(saved.model).toBe('unsloth/Qwen3.8-Flash-Next-GGUF');
    expect(saved.vision).toBe(true); // Qwen3.8 is multimodal
  });

  it('leaves it alone when the saved model is the loaded one, the option is off, or the server is down', async () => {
    unslothModels('DavidAU/Qwen3.8-27B-Ultimate-GGUF');
    expect((await syncServedModel(unsloth)).switched).toBeUndefined();
    clearServedCache();
    unslothModels('unsloth/Qwen3.8-Flash-Next-GGUF');
    expect((await syncServedModel({ ...unsloth, followLoaded: false })).switched).toBeUndefined();
    clearServedCache();
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('Failed to fetch');
    });
    expect((await syncServedModel(unsloth)).switched).toBeUndefined();
  });

  it('never touches cloud connections', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect((await syncServedModel({ ...unsloth, baseUrl: 'https://api.openai.com/v1', model: 'gpt-5' })).switched).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('a connection saved without the key borrows the one its sibling uses for the same server', async () => {
    const keyless = { ...unsloth, id: 'k', apiKey: undefined };
    store[SETTINGS_KEY] = { ...DEFAULT_SETTINGS, providers: [keyless, { ...unsloth, model: 'unsloth/Qwen3.8-Flash-Next-GGUF' }] };
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if ((init.headers as Record<string, string>).Authorization !== 'Bearer sk-unsloth-test') return json({ detail: 'Not authenticated' }, 401);
      if (url.endsWith('/api/inference/loaded-models')) return json({ data: [{ id: 'unsloth/Qwen3.8-Flash-Next-GGUF', loaded: true }] });
      return json({ data: [] });
    });
    const changes = await syncAllServed();
    expect(changes.map((c) => c.provider.id)).toEqual(['k']);
    const saved = (store[SETTINGS_KEY] as typeof DEFAULT_SETTINGS).providers[0];
    expect(saved).toMatchObject({ id: 'k', model: 'unsloth/Qwen3.8-Flash-Next-GGUF', apiKey: 'sk-unsloth-test' });
    // A run with it gets the key too.
    clearServedCache();
    expect((await syncServedModel(keyless)).provider.apiKey).toBe('sk-unsloth-test');
  });

  it('updates every local connection when the panel opens', async () => {
    store[SETTINGS_KEY] = { ...DEFAULT_SETTINGS, providers: [unsloth, { ...unsloth, id: 'c', baseUrl: 'https://openrouter.ai/api/v1', model: 'x' }] };
    unslothModels('unsloth/Qwen3.8-Flash-Next-GGUF');
    const changes = await syncAllServed();
    expect(changes.map((c) => [c.provider.id, c.provider.model])).toEqual([['u', 'unsloth/Qwen3.8-Flash-Next-GGUF']]);
    const providers = (store[SETTINGS_KEY] as typeof DEFAULT_SETTINGS).providers;
    expect(providers.map((p) => p.model)).toEqual(['unsloth/Qwen3.8-Flash-Next-GGUF', 'x']);
  });
});

it('never switches an Ollama chat to a loaded or installed embedding model', () => {
  const cfg = { kind: 'ollama' as const, model: 'chat' };
  const embed = 'nomic-embed-text:latest';
  expect(pickServed(cfg, { models: [embed, 'chat'], loaded: [embed] })).toBeNull();
  expect(pickServed(cfg, { models: [embed], loaded: [] })).toBeNull();
  expect(pickServed(cfg, { models: [embed, 'other'], loaded: [embed, 'other'] })).toBe('other');
});

it.each(['bge_m3', 'org/BGE_M3:latest', 'bge-m3:latest', 'bgeM3', 'multilingual_e5_large'])('does not follow Ollama vector model %s', (name) => {
  const cfg = { kind: 'ollama' as const, model: 'chat' };
  expect(pickServed(cfg, { models: [name, 'chat'], loaded: [name] })).toBeNull();
  expect(pickServed(cfg, { models: [name, 'other'], loaded: [name, 'other'] })).toBe('other');
  expect(pickServed(cfg, { models: [name], loaded: [] })).toBeNull();
});

it('uses Ollama metadata to exclude a renamed vector model from both lists', async () => {
  const vector = { name: 'custom-vector', capabilities: ['embedding'] };
  vi.stubGlobal('fetch', async (url: string) => json({ models: url.endsWith('/api/ps') ? [vector] : [{ name: 'chat' }, vector] }));
  const status = await new OllamaClient({ id: 'o', name: 'Ollama', kind: 'ollama', baseUrl: 'http://localhost:11434', model: 'chat' }).modelStatus();
  expect(status).toEqual({ models: ['chat'], loaded: [] });
});
