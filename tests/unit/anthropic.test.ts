import { afterEach, describe, expect, it, vi } from 'vitest';
import { ANTHROPIC_MAX_TOKENS, AnthropicClient } from '../../src/lib/providers/anthropic';
import { createClient, PRESETS, type ProviderConfig, type Thinking } from '../../src/lib/providers';
import { thinkingFields } from '../../src/lib/providers/openai';
import { ollamaThink } from '../../src/lib/providers/ollama';
import { normalizeSettings } from '../../src/lib/settings-store';

afterEach(() => vi.unstubAllGlobals());

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const bad = (message: string) => new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } }), { status: 400 });

function stub(reply: (body: any, n: number) => Response) {
  const bodies: any[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    bodies.push(body);
    return reply(body, bodies.length);
  });
  return bodies;
}

const answer = { content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' };
const user = [{ role: 'user' as const, content: 'hi' }];

describe('Anthropic client', () => {
  it('leaves room for thinking and caches the prefix', async () => {
    const bodies = stub(() => ok(answer));
    const r = await new AnthropicClient({ id: 'a', name: 'c', kind: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-opus-5-5', apiKey: 'k' }).chat(user, []);
    expect(r.content).toBe('done');
    expect(bodies[0].max_tokens).toBe(ANTHROPIC_MAX_TOKENS);
    expect(bodies[0].cache_control).toEqual({ type: 'ephemeral' });
    expect(bodies[0].temperature).toBeUndefined();
  });

  it('drops temperature when the model refuses sampling parameters, and remembers it', async () => {
    const bodies = stub((b) => ('temperature' in b ? bad('`temperature` is deprecated for this model.') : ok(answer)));
    const client = new AnthropicClient({ id: 'a', name: 'c', kind: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-5-5', apiKey: 'k', temperature: 0.2 });
    expect((await client.chat(user, [])).content).toBe('done');
    expect(bodies.map((b) => 'temperature' in b)).toEqual([true, false]);
    await client.chat(user, []);
    expect(bodies).toHaveLength(3);
    expect('temperature' in bodies[2]).toBe(false);
  });

  it('sends the thinking effort, and drops it for a model that does not take it', async () => {
    const bodies = stub((b) => (b.model === 'claude-haiku-4-5' && 'output_config' in b ? bad('effort: This model does not support the effort parameter.') : ok(answer)));
    const cfg = { id: 'a', name: 'c', kind: 'anthropic' as const, baseUrl: 'https://api.anthropic.com', apiKey: 'k', thinking: 'xhigh' as const };
    await new AnthropicClient({ ...cfg, model: 'claude-opus-5-5' }).chat(user, []);
    expect(bodies[0].output_config).toEqual({ effort: 'xhigh' });
    const old = new AnthropicClient({ ...cfg, model: 'claude-haiku-4-5' });
    expect((await old.chat(user, [])).content).toBe('done');
    await old.chat(user, []);
    expect(bodies.slice(1).map((b) => 'output_config' in b)).toEqual([true, false, false]);
  });

  it('"off" asks for the least effort, "on" leaves the default', async () => {
    const bodies = stub(() => ok(answer));
    const cfg = { id: 'a', name: 'c', kind: 'anthropic' as const, baseUrl: 'https://api.anthropic.com', apiKey: 'k', model: 'claude-opus-5-5' };
    await new AnthropicClient({ ...cfg, thinking: 'off' }).chat(user, []);
    await new AnthropicClient({ ...cfg, thinking: 'on' }).chat(user, []);
    expect(bodies[0].output_config).toEqual({ effort: 'low' });
    expect('output_config' in bodies[1]).toBe(false);
  });

  it('does not retry an unrelated 400', async () => {
    const bodies = stub(() => bad('messages: at least one message is required'));
    const client = new AnthropicClient({ id: 'a', name: 'c', kind: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-opus-4-8', apiKey: 'k', temperature: 0.2 });
    await expect(client.chat(user, [])).rejects.toThrow(/at least one message/);
    expect(bodies).toHaveLength(1);
  });

  it('reports a refusal instead of an empty answer', async () => {
    stub(() => ok({ content: [], stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber', explanation: null } }));
    const client = new AnthropicClient({ id: 'a', name: 'c', kind: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-opus-5-5', apiKey: 'k' });
    await expect(client.chat(user, [])).rejects.toThrow(/cyber/);
  });
});

describe('cloud presets', () => {
  it('xAI, DeepSeek, Groq, Mistral and OpenGateway use the OpenAI-compatible client with a key', () => {
    for (const key of ['xai', 'deepseek', 'groq', 'mistral', 'opengateway']) {
      const p = PRESETS.find((x) => x.key === key)!;
      expect(p).toMatchObject({ kind: 'openai', local: false, needsKey: true });
      expect(p.baseUrl).toMatch(/^https:\/\/.+\/v1$/);
      expect(p.keyUrl).toMatch(/^https:\/\//);
    }
  });

  it('points OpenGateway at its OpenAI-compatible API and console', () => {
    const p = PRESETS.find((x) => x.key === 'opengateway')!;
    expect(p.baseUrl).toBe('https://apis.opengateway.ai/v1');
    expect(p.keyUrl).toBe('https://opengateway.ai/api-keys');
  });

  it('sends no local-only fields to a cloud preset', async () => {
    const bodies = stub(() => ok({ choices: [{ message: { content: 'ok' } }] }));
    const xai = PRESETS.find((x) => x.key === 'xai')!;
    await createClient({ id: 'x', name: xai.label, kind: xai.kind, baseUrl: xai.baseUrl, model: 'grok-4', apiKey: 'k', think: false }).chat(user, []);
    expect(bodies[0]).not.toHaveProperty('chat_template_kwargs');
    expect(bodies[0]).not.toHaveProperty('max_tokens');
    // "off" is the cloud API's own switch, not the template's.
    expect(bodies[0].reasoning_effort).toBe('none');
  });
});

describe('thinking level on OpenAI-compatible servers', () => {
  const cfg = (baseUrl: string, thinking?: Thinking, extra: Partial<ProviderConfig> = {}): ProviderConfig => ({ id: 'o', name: 'o', kind: 'openai', baseUrl, model: 'm', apiKey: 'k', thinking, ...extra });
  const done = { choices: [{ message: { content: 'done' } }] };

  it('speaks each server\'s dialect', () => {
    expect(thinkingFields(cfg('https://api.openai.com/v1', 'max'), false)).toEqual({ reasoning_effort: 'xhigh' });
    expect(thinkingFields(cfg('https://api.openai.com/v1', 'off'), false)).toEqual({ reasoning_effort: 'none' });
    expect(thinkingFields(cfg('https://api.openai.com/v1', 'on'), false)).toEqual({});
    expect(thinkingFields(cfg('https://generativelanguage.googleapis.com/v1beta/openai', 'xhigh'), false)).toEqual({ reasoning_effort: 'high' });
    expect(thinkingFields(cfg('https://openrouter.ai/api/v1', 'high'), false)).toEqual({ reasoning: { effort: 'high' } });
    expect(thinkingFields(cfg('https://openrouter.ai/api/v1', 'on'), false)).toEqual({ reasoning: { enabled: true } });
    expect(thinkingFields(cfg('https://dashscope-intl.aliyuncs.com/compatible-mode/v1', 'medium'), false)).toEqual({ enable_thinking: true, thinking_budget: 4096 });
    expect(thinkingFields(cfg('https://dashscope-intl.aliyuncs.com/compatible-mode/v1', 'max'), false)).toEqual({ enable_thinking: true });
    expect(thinkingFields(cfg('https://dashscope-intl.aliyuncs.com/compatible-mode/v1', 'off'), false)).toEqual({ enable_thinking: false });
    expect(thinkingFields(cfg('http://localhost:8080/v1', 'xhigh'), true)).toEqual({ chat_template_kwargs: { enable_thinking: true, reasoning_effort: 'high' }, reasoning_effort: 'high' });
    expect(thinkingFields(cfg('http://localhost:8080/v1', 'on'), true)).toEqual({ chat_template_kwargs: { enable_thinking: true } });
    expect(thinkingFields(cfg('http://localhost:1234/v1', 'off'), true)).toEqual({ chat_template_kwargs: { enable_thinking: false }, reasoning_effort: 'none' });
    expect(thinkingFields(cfg('http://localhost:1234/v1', undefined, { think: false }), true)).toEqual({ chat_template_kwargs: { enable_thinking: false }, reasoning_effort: 'none' });
    expect(thinkingFields(cfg('http://localhost:1234/v1'), true)).toEqual({});
  });

  it('drops a refused field, keeps the rest, and remembers', async () => {
    const bodies = stub((b) => (b.reasoning_effort ? new Response(JSON.stringify({ error: { message: 'reasoning_effort "none" is not supported' } }), { status: 400 }) : ok(done)));
    const c = createClient(cfg('http://localhost:8000/v1', 'off', { model: 'vllm-model' }));
    expect((await c.chat(user, [])).content).toBe('done');
    await c.chat(user, []);
    expect(bodies.map((b) => b.reasoning_effort ?? null)).toEqual(['none', null, null]);
    expect(bodies.every((b) => b.chat_template_kwargs?.enable_thinking === false)).toBe(true);
  });

  it('a thinking-only Qwen model gets the request without the off switch', async () => {
    const bodies = stub((b) => (b.enable_thinking === false ? new Response(JSON.stringify({ error: { message: 'The value of the enable_thinking parameter is restricted to True.' } }), { status: 400 }) : ok(done)));
    const r = await createClient(cfg('https://dashscope-intl.aliyuncs.com/compatible-mode/v1', 'off', { model: 'qwen-thinking-only' })).chat(user, []);
    expect(r.content).toBe('done');
    expect(bodies.map((b) => 'enable_thinking' in b)).toEqual([true, false]);
  });
});

describe('thinking level on Ollama', () => {
  it('sends a level, then on, then nothing, as the model refuses each', async () => {
    expect([undefined, 'off', 'on', 'medium', 'max'].map((x) => ollamaThink(x as Thinking | undefined))).toEqual([false, false, true, 'medium', 'high']);
    const bodies = stub((b) => (typeof b.think === 'string' ? new Response(JSON.stringify({ error: 'think value "high" is not supported for this model' }), { status: 400 }) : ok({ message: { content: 'done' } })));
    const r = await createClient({ id: 'l', name: 'l', kind: 'ollama', baseUrl: 'http://localhost:11434', model: 'qwen3', thinking: 'high' }).chat(user, []);
    expect(r.content).toBe('done');
    expect(bodies.map((b) => b.think)).toEqual(['high', true]);
  });
});

describe('older settings', () => {
  it('turn the on/off switch and a stray effort into a thinking level', () => {
    const base = { id: 'p', kind: 'openai', baseUrl: 'http://localhost:1234/v1', model: 'm' };
    const read = (extra: object) => normalizeSettings({ providers: [{ ...base, ...extra }], activeProviderId: 'p' }).providers[0];
    expect(read({ think: true }).thinking).toBe('on');
    expect(read({ think: false }).thinking).toBe('off');
    expect(read({ effort: 'high' }).thinking).toBe('high');
    expect(read({ thinking: 'low', think: true }).thinking).toBe('low');
    expect(read({}).thinking).toBeUndefined();
  });
});
