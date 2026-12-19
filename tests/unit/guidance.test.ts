import { describe, expect, it, vi } from 'vitest';
import type { ChatMessage, ChatResult, LLMClient, ToolCall } from '../../src/lib/providers/types';
import { setLang } from '../../src/lib/i18n';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
  tabs: { onCreated: { addListener: () => {} } },
});

const { RunGuidance, SKIPPED_FOR_GUIDANCE, VOIDED_APPROVAL, guidanceMessage } = await import('../../src/lib/agent/guidance');
const { runAgent } = await import('../../src/lib/agent/agent');
const { runTask, PLAN_SYSTEM } = await import('../../src/lib/agent/split');
type AgentEvent = import('../../src/lib/agent/agent').AgentEvent;
type GuidanceEntry = import('../../src/lib/agent/guidance').GuidanceEntry;

setLang('en');

describe('RunGuidance', () => {
  it('queues instructions as pending and applies them once, in order', () => {
    const seen: GuidanceEntry[] = [];
    const g = new RunGuidance('run-1', { onEntry: (e) => seen.push(e) });
    expect(g.submit('add', '  모바일도 확인  ')).toMatchObject({ ok: true });
    expect(g.submit('add', '스크린샷도')).toMatchObject({ ok: true });
    expect(g.hasPending()).toBe(true);
    expect(g.take()).toEqual({ change: false, texts: ['모바일도 확인', '스크린샷도'] });
    expect(g.hasPending()).toBe(false);
    expect(g.take()).toBeNull();
    expect(seen.map((e) => `${e.text}:${e.state}`)).toEqual(['모바일도 확인:pending', '스크린샷도:pending', '모바일도 확인:applied', '스크린샷도:applied']);
    expect(g.version).toBe(0);
  });

  it('a change makes the instructions queued before it moot and bumps the plan version', () => {
    const states = new Map<string, string>();
    const g = new RunGuidance('run-1', { onEntry: (e) => states.set(e.text, e.state) });
    g.submit('add', 'A');
    g.submit('change', 'B');
    g.submit('add', 'C');
    expect(g.hasPendingChange()).toBe(true);
    expect(g.take()).toEqual({ change: true, texts: ['B', 'C'] });
    expect([...states]).toEqual([['A', 'discarded'], ['B', 'applied'], ['C', 'applied']]);
    expect(g.version).toBe(1);
  });

  it('refuses an instruction written against an older plan, an empty one, and any after the run ended', () => {
    const g = new RunGuidance('run-1');
    g.submit('change', 'new plan');
    g.take();
    expect(g.submit('add', 'late', 0)).toEqual({ ok: false, reason: 'stale' });
    expect(g.submit('add', 'fresh', 1)).toMatchObject({ ok: true });
    expect(g.submit('add', '   ')).toEqual({ ok: false, reason: 'empty' });
    g.end();
    expect(g.submit('add', 'after the end')).toEqual({ ok: false, reason: 'ended' });
  });

  it('what is still pending when the run ends is dropped, never delivered', () => {
    const states: string[] = [];
    const g = new RunGuidance('run-1', { onEntry: (e) => states.push(e.state) });
    g.submit('add', 'too late');
    g.end();
    expect(g.take()).toBeNull();
    expect(states).toEqual(['pending', 'discarded']);
  });

  it('a withdrawn question is told apart from the user\'s own "no", once', () => {
    const g = new RunGuidance('run-1');
    expect(g.consumeVoided()).toBe(false);
    g.markVoided();
    expect(g.consumeVoided()).toBe(true);
    expect(g.consumeVoided()).toBe(false);
    g.markVoided();
    g.submit('change', 'x');
    g.take();
    expect(g.consumeVoided()).toBe(false);
  });
});

const table = (id: string): ToolCall => ({ id, name: 'present_table', arguments: { columns: ['a'], rows: [['1']] } });

function scripted(reply: (messages: ChatMessage[], n: number) => Partial<ChatResult>) {
  const seen: ChatMessage[][] = [];
  const client: LLMClient = {
    async listModels() {
      return [];
    },
    async chat(messages) {
      seen.push(structuredClone(messages));
      return { content: '', toolCalls: [], ...reply(messages, seen.length - 1) };
    },
  };
  return { client, seen };
}

const lastUser = (messages: ChatMessage[]) => messages.filter((m) => m.role === 'user').at(-1)?.content ?? '';
const toolResults = (history: ChatMessage[]) => history.filter((m): m is Extract<ChatMessage, { role: 'tool' }> => m.role === 'tool');

describe('a running agent takes instructions up before its next action', () => {
  it('"add": the action in progress finishes, the next one does not run, the model reads the instruction and the plan goes on', async () => {
    const g = new RunGuidance('run-1');
    const { client, seen } = scripted((messages, n) => {
      if (n === 0) return { toolCalls: [table('a'), table('b')] };
      return { content: lastUser(messages).includes('모바일도 확인') ? 'done with the extra' : 'missed it' };
    });
    const history: ChatMessage[] = [{ role: 'user', content: 'go' }];
    const events: AgentEvent[] = [];
    await runAgent({
      client,
      ctx: { browser: {} as never, vision: false },
      history,
      stream: false,
      guidance: g,
      signal: new AbortController().signal,
      onEvent: (e) => {
        events.push(e);
        // Sent while the first action runs.
        if (e.type === 'tool-start' && e.call.id === 'a') g.submit('add', '모바일도 확인');
      },
    });

    const results = toolResults(history);
    expect(results.map((r) => r.toolCallId)).toEqual(['a', 'b']);
    expect(results[0].content).not.toBe(SKIPPED_FOR_GUIDANCE);
    expect(results[1].content).toBe(SKIPPED_FOR_GUIDANCE);
    expect(events.filter((e) => e.type === 'tool-start')).toHaveLength(1);
    expect(seen).toHaveLength(2);
    expect(lastUser(seen[1])).toBe(guidanceMessage({ change: false, texts: ['모바일도 확인'] }));
    expect(lastUser(seen[1])).toContain('Keep the rest of your plan');
    expect(events.at(-1)).toEqual({ type: 'done', reason: 'answer' });
    expect(history.at(-1)).toEqual({ role: 'assistant', content: 'done with the extra', reasoning: undefined, toolCalls: undefined });
  });

  it('is applied even when it came in while the model was writing its final answer', async () => {
    const g = new RunGuidance('run-1');
    const { client, seen } = scripted((messages, n) => {
      if (n === 0) {
        g.submit('add', '끝나기 전에 하나 더');
        return { content: 'all done' };
      }
      return { content: lastUser(messages).includes('끝나기 전에 하나 더') ? 'did the extra' : 'missed' };
    });
    const history: ChatMessage[] = [{ role: 'user', content: 'go' }];
    const events: AgentEvent[] = [];
    await runAgent({ client, ctx: { browser: {} as never, vision: false }, history, stream: false, guidance: g, signal: new AbortController().signal, onEvent: (e) => events.push(e) });
    expect(seen).toHaveLength(2);
    expect(history.at(-1)).toMatchObject({ role: 'assistant', content: 'did the extra' });
  });

  it('"change" while a question to the user waits: that question is void (not a decline), the run goes on with the changed task', async () => {
    const g = new RunGuidance('run-1');
    const { client, seen } = scripted((messages, n) => {
      if (n === 0) return { toolCalls: [{ id: 'js', name: 'evaluate_js', arguments: { expression: '1+1' } }, table('after')] };
      return { content: lastUser(messages).includes('CHANGED the task') ? 'new plan done' : 'old plan' };
    });
    const history: ChatMessage[] = [{ role: 'user', content: 'go' }];
    const events: AgentEvent[] = [];
    await runAgent({
      client,
      ctx: {
        browser: {} as never,
        vision: false,
        toolGroups: { dev: true },
        // The approval card: the change withdraws it, and the card answers "no".
        confirmEval: async () => {
          g.submit('change', '대신 가격만 비교해 줘');
          g.markVoided();
          return false;
        },
      },
      history,
      stream: false,
      guidance: g,
      signal: new AbortController().signal,
      onEvent: (e) => events.push(e),
    });
    const results = toolResults(history);
    expect(results[0].content).toBe(VOIDED_APPROVAL);
    expect(results[1].content).toBe(SKIPPED_FOR_GUIDANCE);
    expect(events.at(-1)).toEqual({ type: 'done', reason: 'answer' });
    expect(lastUser(seen[1])).toContain('대신 가격만 비교해 줘');
    expect(lastUser(seen[1])).toContain('Any approval the user gave before does not count');
    expect(g.version).toBe(1);
  });

  it('the user\'s own "no" still ends the run as declined', async () => {
    const g = new RunGuidance('run-1');
    const { client } = scripted(() => ({ toolCalls: [{ id: 'js', name: 'evaluate_js', arguments: { expression: '1+1' } }] }));
    const events: AgentEvent[] = [];
    await runAgent({ client, ctx: { browser: {} as never, vision: false, toolGroups: { dev: true }, confirmEval: async () => false }, history: [{ role: 'user', content: 'go' }], stream: false, guidance: g, signal: new AbortController().signal, onEvent: (e) => events.push(e) });
    expect(events.at(-1)).toEqual({ type: 'done', reason: 'declined' });
  });

  it('a run with no guidance behaves as before', async () => {
    const { client } = scripted((_m, n) => (n === 0 ? { toolCalls: [table('a')] } : { content: 'ok' }));
    const events: AgentEvent[] = [];
    await runAgent({ client, ctx: { browser: {} as never, vision: false }, history: [{ role: 'user', content: 'go' }], stream: false, signal: new AbortController().signal, onEvent: (e) => events.push(e) });
    expect(events.at(-1)).toEqual({ type: 'done', reason: 'answer' });
  });
});

describe('a change during a planned run starts the plan over', () => {
  const isPlanner = (messages: ChatMessage[]) => messages[0]?.content === PLAN_SYSTEM;
  const text = (messages: ChatMessage[]) => messages.map((m) => m.content).join('\n');

  it('drops the rest of the plan, keeps what was done in the history, and plans the changed request', async () => {
    const g = new RunGuidance('run-1');
    const { client, seen } = scripted((messages, n) => {
      const all = text(messages);
      if (isPlanner(messages)) return { content: '1. 상품 표 만들기\n2. 가격 비교하기\n3. 결과 정리하기' };
      if (all.includes('Do step 1 now')) return n < 3 ? { toolCalls: [table('t1')] } : { content: '표 완료' };
      if (all.includes('Do step 2 now')) return { content: 'should not run' };
      if (all.includes('가격만')) return { content: '가격만 비교했습니다.' };
      return { content: `unexpected: ${all.slice(-200)}` };
    });
    const history: ChatMessage[] = [];
    const events: AgentEvent[] = [];
    await runTask({
      text: '1. 상품 표 만들기\n2. 가격 비교하기',
      split: true,
      turn: async (request) => ({ role: 'user', content: `User request: ${request}` }),
      client,
      ctx: { browser: {} as never, vision: false },
      history,
      maxSteps: 5,
      guidance: g,
      signal: new AbortController().signal,
      onEvent: (e) => {
        events.push(e);
        if (e.type === 'tool-start') g.submit('change', '가격만 비교해 줘');
      },
    });

    const steps = events.filter((e): e is Extract<AgentEvent, { type: 'step' }> => e.type === 'step').map((e) => `${e.index}:${e.status}`);
    expect(steps).toEqual(['0:running', '0:pending']);
    expect(seen.some((c) => text(c).includes('Do step 2 now'))).toBe(false);
    // The changed request is a short one: it runs as one task, not as the old plan.
    expect(events.filter((e) => e.type === 'plan')).toHaveLength(1);
    const compact = history.find((m) => m.role === 'user' && m.content.includes('The user then changed the rest of the work'));
    expect(compact?.content).toContain('1. 상품 표 만들기');
    expect(history.at(-1)).toMatchObject({ role: 'assistant', content: '가격만 비교했습니다.' });
    expect(events.filter((e) => e.type === 'done')).toEqual([{ type: 'done', reason: 'answer' }]);
    expect(g.version).toBe(1);
  });
});
