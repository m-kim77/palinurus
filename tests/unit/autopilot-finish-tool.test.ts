import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { FinishCall } from '../../src/lib/autopilot/judge';
import type { ChatMessage, LLMClient } from '../../src/lib/providers/types';

type Tools = typeof import('../../src/lib/agent/tools');
type Agent = typeof import('../../src/lib/agent/agent');
let tools: Tools;
let agent: Agent;

beforeAll(async () => {
  vi.stubGlobal('chrome', {
    debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
    tabs: { onCreated: { addListener: () => {} }, onRemoved: { addListener: () => {} }, onUpdated: { addListener: () => {} } },
    runtime: { id: 'ext' },
    storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} }, session: { get: async () => ({}), set: async () => {}, remove: async () => {} }, onChanged: { addListener: () => {} } },
  });
  tools = await import('../../src/lib/agent/tools');
  agent = await import('../../src/lib/agent/agent');
});

const columns = [
  { name: '가격', required: true },
  { name: '비고', required: false },
];
const base = () => ({ browser: {} as never, folders: [], vision: false });

describe('finish_item', () => {
  it('is offered only to a run that has a ledger to report to', () => {
    expect(tools.getToolDefs(base()).some((d) => d.name === 'finish_item')).toBe(false);
    const def = tools.getToolDefs({ ...base(), finishItem: { columns, submit: () => {} } }).find((d) => d.name === 'finish_item');
    expect(def?.description).toContain('"가격"');
    expect(def?.description).toContain('"비고" (optional)');
  });

  it('hands a valid call to the runner and closes the item', async () => {
    const got: FinishCall[] = [];
    const out = await tools.executeTool('finish_item', { status: 'done', values: { 가격: '1200' }, reason: '읽음' }, { ...base(), finishItem: { columns, submit: (f) => got.push(f) } });
    expect(out.final).toBe(true);
    expect(got).toEqual([{ status: 'done', values: { 가격: '1200' }, reason: '읽음', next: '', note: '' }]);
  });

  it('refuses a malformed call without closing the item, and is refused outright elsewhere', async () => {
    const submit = vi.fn();
    const bad = await tools.executeTool('finish_item', { status: 'great' }, { ...base(), finishItem: { columns, submit } });
    expect(bad).toMatchObject({ error: true });
    expect(bad.final).toBeUndefined();
    expect(submit).not.toHaveBeenCalled();
    expect(await tools.executeTool('finish_item', { status: 'done' }, base())).toMatchObject({ error: true });
  });

  it('ends the agent run as soon as it is called: the model is not asked again', async () => {
    const chat = vi.fn(async () => ({ content: '', toolCalls: [{ id: 'c1', name: 'finish_item', arguments: { status: 'skipped', reason: '품절' } }] }));
    const client = { chat } as unknown as LLMClient;
    const history: ChatMessage[] = [{ role: 'user', content: 'item' }];
    const got: FinishCall[] = [];
    const reasons: string[] = [];
    await agent.runAgent({
      client,
      ctx: { ...base(), finishItem: { columns, submit: (f) => got.push(f) } },
      history,
      maxSteps: 5,
      stream: false,
      signal: new AbortController().signal,
      onEvent: (e) => {
        if (e.type === 'done') reasons.push(e.reason);
      },
    });
    expect(chat).toHaveBeenCalledTimes(1);
    expect(reasons).toEqual(['answer']);
    expect(got[0]).toMatchObject({ status: 'skipped', reason: '품절' });
    expect(history[history.length - 1]).toMatchObject({ role: 'tool', name: 'finish_item' });
  });

  it('tells the model the rules of an unattended item in the system prompt', () => {
    expect(agent.buildSystemPrompt({ folders: [], vision: false, finishItem: { columns, submit: () => {} } })).toContain('finish_item exactly once');
    expect(agent.buildSystemPrompt({ folders: [], vision: false })).not.toContain('finish_item');
  });
});
