import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../../src/lib/agent/agent';
import { REPEAT_LIMIT, isRepeating, rememberStep, stepSignature } from '../../src/lib/agent/repeat';
import type { ChatMessage, ChatResult, LLMClient, ToolCall } from '../../src/lib/providers/types';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
  tabs: { onCreated: { addListener: () => {} } },
});
const { runAgent } = await import('../../src/lib/agent/agent');

const call = (name: string, args: Record<string, unknown> = {}): ToolCall => ({ id: Math.random().toString(36), name, arguments: args });

describe('stepSignature', () => {
  it('is the same for the same actions with the same results, whatever the call ids or argument order', () => {
    const a = stepSignature([call('click', { ref: 3, x: 1 })], ['Clicked']);
    const b = stepSignature([call('click', { x: 1, ref: 3 })], ['Clicked']);
    expect(a).toBe(b);
  });

  it('differs when the arguments or the result differ', () => {
    const base = stepSignature([call('scroll', { direction: 'down' })], ['page A']);
    expect(stepSignature([call('scroll', { direction: 'up' })], ['page A'])).not.toBe(base);
    expect(stepSignature([call('scroll', { direction: 'down' })], ['page B'])).not.toBe(base);
  });
});

describe('isRepeating', () => {
  it(`says yes once the latest step has been seen ${REPEAT_LIMIT} times`, () => {
    const seen = Array.from({ length: REPEAT_LIMIT }, () => 'a').reduce<readonly string[]>((s, x) => rememberStep(s, x), []);
    expect(isRepeating(seen)).toBe(true);
    expect(isRepeating(seen.slice(1))).toBe(false);
  });

  it('catches two steps going back and forth', () => {
    const seen = ['a', 'b', 'a', 'b', 'a'].reduce<readonly string[]>((s, x) => rememberStep(s, x), []);
    expect(isRepeating(seen)).toBe(true);
  });

  it('leaves steps that keep making progress alone', () => {
    const seen = ['a', 'b', 'c', 'd', 'e', 'f'].reduce<readonly string[]>((s, x) => rememberStep(s, x), []);
    expect(isRepeating(seen)).toBe(false);
  });

  it('does not change the list it was given', () => {
    const seen: readonly string[] = ['a'];
    rememberStep(seen, 'b');
    expect(seen).toEqual(['a']);
  });
});

/** A model that calls the tool `next()` names, forever, and counts its calls. */
function looping(next: (n: number) => string): LLMClient & { calls: number } {
  const c = {
    calls: 0,
    async chat(): Promise<ChatResult> {
      const n = c.calls++;
      return { content: '', toolCalls: [call(next(n))] };
    },
    async listModels() {
      return [];
    },
  };
  return c;
}

async function run(client: LLMClient, maxSteps?: number) {
  const history: ChatMessage[] = [{ role: 'user', content: 'User request: do it' }];
  const events: AgentEvent[] = [];
  await runAgent({ client, ctx: { browser: {} as never, folders: [], vision: false }, history, maxSteps, signal: new AbortController().signal, onEvent: (e) => events.push(e) });
  return { history, done: events.findLast((e) => e.type === 'done') };
}

describe('runAgent and repeated steps', () => {
  it('warns the model once, then stops when it keeps doing the same thing with the same result', async () => {
    const client = looping(() => 'same_tool');
    const { history, done } = await run(client);
    expect(done).toEqual({ type: 'done', reason: 'repeating' });
    expect(client.calls).toBe(REPEAT_LIMIT + 1);
    const warned = history.filter((m) => m.role === 'tool' && /same action/i.test(m.content));
    expect(warned).toHaveLength(1);
  });

  it('keeps going past the old 25-step cap when there is no limit and every step is new', async () => {
    const client = looping((n) => (n < 40 ? `tool_${n}` : ''));
    const stopAfter = 40;
    const c: LLMClient & { calls: number } = {
      calls: 0,
      async chat(...args) {
        c.calls++;
        if (c.calls > stopAfter) return { content: 'all done', toolCalls: [] };
        return client.chat(...args);
      },
      listModels: client.listModels,
    };
    const { done } = await run(c);
    expect(done).toEqual({ type: 'done', reason: 'answer' });
    expect(c.calls).toBe(stopAfter + 1);
  });

  it('still stops at a limit the user set', async () => {
    const client = looping((n) => `tool_${n}`);
    const { done } = await run(client, 5);
    expect(done).toEqual({ type: 'done', reason: 'max-steps' });
    expect(client.calls).toBe(5);
  });
});
