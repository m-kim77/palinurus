import { afterEach, describe, expect, it, vi } from 'vitest';
import { ANTHROPIC_MAX_TOKENS, AnthropicClient } from '../../src/lib/providers/anthropic';
import { createClient, PRESETS } from '../../src/lib/providers';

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
    const cfg = { id: 'a', name: 'c', kind: 'anthropic' as const, baseUrl: 'https://api.anthropic.com', apiKey: 'k', effort: 'xhigh' as const };
    await new AnthropicClient({ ...cfg, model: 'claude-opus-5-5' }).chat(user, []);
    expect(bodies[0].output_config).toEqual({ effort: 'xhigh' });
    const old = new AnthropicClient({ ...cfg, model: 'claude-haiku-4-5' });
    expect((await old.chat(user, [])).content).toBe('done');
    await old.chat(user, []);
    expect(bodies.slice(1).map((b) => 'output_config' in b)).toEqual([true, false, false]);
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
  it('xAI, DeepSeek, Groq and Mistral use the OpenAI-compatible client with a key', () => {
    for (const key of ['xai', 'deepseek', 'groq', 'mistral']) {
      const p = PRESETS.find((x) => x.key === key)!;
      expect(p).toMatchObject({ kind: 'openai', local: false, needsKey: true });
      expect(p.baseUrl).toMatch(/^https:\/\/.+\/v1$/);
      expect(p.keyUrl).toMatch(/^https:\/\//);
    }
  });

  it('sends no local-only fields to a cloud preset', async () => {
    const bodies = stub(() => ok({ choices: [{ message: { content: 'ok' } }] }));
    const xai = PRESETS.find((x) => x.key === 'xai')!;
    await createClient({ id: 'x', name: xai.label, kind: xai.kind, baseUrl: xai.baseUrl, model: 'grok-4', apiKey: 'k', think: false }).chat(user, []);
    expect(bodies[0]).not.toHaveProperty('chat_template_kwargs');
    expect(bodies[0]).not.toHaveProperty('reasoning_effort');
    expect(bodies[0]).not.toHaveProperty('max_tokens');
  });
});

describe('OpenAI-compatible reasoning effort', () => {
  const openai = (baseUrl: string, model: string, extra = {}) => createClient({ id: 'o', name: 'o', kind: 'openai', baseUrl, model, apiKey: 'k', effort: 'high', ...extra });
  const done = { choices: [{ message: { content: 'done' } }] };
  const refuse = () => new Response(JSON.stringify({ error: { message: "Unrecognized request argument supplied: reasoning_effort" } }), { status: 400 });

  it('sends reasoning_effort to cloud APIs and maps max to xhigh', async () => {
    const bodies = stub(() => ok(done));
    await openai('https://api.openai.com/v1', 'gpt-5.2').chat(user, []);
    await openai('https://api.openai.com/v1', 'gpt-5.2', { effort: 'max' }).chat(user, []);
    expect(bodies.map((b) => b.reasoning_effort)).toEqual(['high', 'xhigh']);
  });

  it('uses reasoning.effort on OpenRouter', async () => {
    const bodies = stub(() => ok(done));
    await openai('https://openrouter.ai/api/v1', 'x/y').chat(user, []);
    expect(bodies[0].reasoning).toEqual({ effort: 'high' });
    expect(bodies[0].reasoning_effort).toBeUndefined();
  });

  it('drops it for a model that refuses it, and remembers', async () => {
    const bodies = stub((b) => (b.reasoning_effort ? refuse() : ok(done)));
    const c = openai('https://api.example.com/v1', 'plain-model');
    expect((await c.chat(user, [])).content).toBe('done');
    await c.chat(user, []);
    expect(bodies.map((b) => b.reasoning_effort ?? null)).toEqual(['high', null, null]);
  });

  it('local servers with thinking off still get "none"', async () => {
    const bodies = stub(() => ok(done));
    await openai('http://localhost:1234/v1', 'gemma', { think: false }).chat(user, []);
    expect(bodies[0].reasoning_effort).toBe('none');
  });
});
