import { describe, expect, it, vi } from 'vitest';
import type { ChatMessage, ChatResult, LLMClient, ToolCall, ToolDef } from '../../src/lib/providers/types';
import { makeSitePolicy } from '../../src/lib/agent/sites';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
  tabs: { onCreated: { addListener: () => {} } },
});
const { hasCaptures, saveCapture, forgetCaptures } = await import('../../src/lib/files/captures');
const { looksLong, parsePlan, runTask, MAX_PLAN_STEPS, PLAN_SYSTEM } = await import('../../src/lib/agent/split');
type AgentEvent = import('../../src/lib/agent/agent').AgentEvent;
type RunOptions = import('../../src/lib/agent/agent').RunOptions;

describe('which requests are planned', () => {
  it('leaves short requests and simple chains alone', () => {
    for (const s of ['이 페이지 요약해줘', '검색하고 첫 결과 열어줘', '네이버에서 날씨 검색해서 알려줘', '웹에서 찾아서 출처도 알려줘', '로그인하고 장바구니에 담고 결제 페이지까지 가줘', 'Log in, add the cheapest item to the cart and go to checkout', '파이썬 최신 버전 찾아줘']) {
      expect(looksLong(s), s).toBe(false);
    }
  });

  it('plans lists, loops, long chains and long texts', () => {
    expect(looksLong('1. 로그인\n2. 장바구니 열기')).toBe(true);
    expect(looksLong('상품 5개 각각 장바구니에 담아줘')).toBe(true);
    expect(looksLong('Open each product page and note the price')).toBe(true);
    expect(looksLong('로그인하고 장바구니에 담고 쿠폰 넣고 결제 페이지까지 가줘')).toBe(true);
    expect(looksLong('Log in, open settings, turn on 2FA, then go back to the dashboard')).toBe(true);
    expect(looksLong('가'.repeat(150))).toBe(true);
  });
});

describe('reading a plan', () => {
  it('takes numbered steps, "ONE" is one task', () => {
    expect(parsePlan('1. 로그인 페이지로 이동\n2) 이메일과 비밀번호 입력 후 로그인\n3. **장바구니** 열기')).toEqual(['로그인 페이지로 이동', '이메일과 비밀번호 입력 후 로그인', '장바구니 열기']);
    expect(parsePlan('ONE')).toEqual([]);
    expect(parsePlan('1. Just this')).toEqual([]);
    expect(parsePlan('<think>1. no\n2. no</think>\nONE')).toEqual([]);
  });

  it('sub-points stay in their step; bullets count when nothing is numbered', () => {
    expect(parsePlan('1. Log in\n   - type the email\n   - type the password\n2. Open the cart')).toEqual(['Log in', 'Open the cart']);
    expect(parsePlan('- Log in\n- Open the cart')).toEqual(['Log in', 'Open the cart']);
  });

  it(`merges anything past ${MAX_PLAN_STEPS} steps into the last one`, () => {
    const steps = parsePlan(Array.from({ length: 10 }, (_, i) => `${i + 1}. s${i + 1}`).join('\n'));
    expect(steps).toHaveLength(MAX_PLAN_STEPS);
    expect(steps.at(-1)).toBe('s8 → s9 → s10');
  });
});

type Call = { messages: ChatMessage[]; tools: ToolDef[] };

/** A model scripted by a function of the call; records every call. */
function model(reply: (c: Call, n: number) => Partial<ChatResult> | Error) {
  const calls: Call[] = [];
  const client: LLMClient = {
    async chat(messages, tools) {
      const c = { messages: structuredClone(messages), tools };
      calls.push(c);
      const r = reply(c, calls.length - 1);
      if (r instanceof Error) throw r;
      return { content: '', toolCalls: [], ...r };
    },
    async listModels() {
      return [];
    },
  };
  return { client, calls };
}

const userText = (c: Call) => c.messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
const isPlanner = (c: Call) => c.messages[0].content === PLAN_SYSTEM;
const isFinal = (c: Call) => userText(c).includes('Now write the final answer');
const table = (id: string): ToolCall => ({ id, name: 'present_table', arguments: { columns: ['a'], rows: [['1']] } });

async function run(text: string, client: LLMClient, opts: { history?: ChatMessage[]; split?: boolean; signal?: AbortSignal; refresh?: RunOptions['refresh'] } = {}) {
  const events: AgentEvent[] = [];
  const history = opts.history ?? [];
  await runTask({
    text,
    split: opts.split ?? true,
    turn: async (request) => ({ role: 'user', content: `Current page:\n<page_snapshot>\n[1] button "Go"\n</page_snapshot>\n\nUser request: ${request}` }),
    client,
    ctx: { browser: {} as never, folders: [], vision: false },
    history,
    maxSteps: 5,
    refresh: opts.refresh,
    signal: opts.signal ?? new AbortController().signal,
    onEvent: (e) => events.push(e),
  });
  return { events, history };
}

const LONG = '1. 상품 표 만들기\n2. 가격 비교하기';

describe('reading the tool rules again (refresh)', () => {
  const sitesOn: NonNullable<RunOptions['refresh']> = async (c) => ({ ...c, sites: makeSitePolicy('example.com', '')! });

  it('reaches every model call of a request run as one task', async () => {
    const { client, calls } = model(() => ({ content: 'done' }));
    const refresh = vi.fn(sitesOn);

    await run('표 만들어줘', client, { refresh });

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(calls[0].messages[0].content).toMatch(/Site limit/);
  });

  it('reaches every model call of every step, and the final answer', async () => {
    const { client, calls } = model((c) => {
      if (isPlanner(c)) return { content: LONG };
      return { content: isFinal(c) ? 'all done' : 'step done' };
    });
    const refresh = vi.fn(sitesOn);

    await run(LONG, client, { refresh });

    // Two steps of one model call each, then the final answer.
    expect(refresh).toHaveBeenCalledTimes(3);
    for (const c of calls.filter((x) => !isPlanner(x))) expect(c.messages[0].content).toMatch(/Site limit/);
  });
});

describe('running a long request step by step', () => {
  it('each step starts fresh with the plan and the notes so far; the chat keeps only the outcome', async () => {
    const { client, calls } = model((c) => {
      if (isPlanner(c)) return { content: '1. 상품 표 만들기\n2. 가격 비교하기' };
      if (isFinal(c)) return { content: '표를 만들고 가격을 비교했습니다.' };
      const u = userText(c);
      const tools = c.messages.filter((m) => m.role === 'tool').length;
      if (u.includes('Do step 1 now')) return tools ? { content: '표 완료: 3개 상품, 최저가 9,900원' } : { toolCalls: [table('t1')] };
      if (u.includes('Do step 2 now')) return { content: '최저가는 B 상품' };
      return { content: 'unexpected' };
    });
    const earlier: ChatMessage[] = [
      { role: 'user', content: 'Current page:\n<page_snapshot>…</page_snapshot>\n\nUser request: 쇼핑몰 열어줘' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'x', name: 'navigate', arguments: {} }] },
      { role: 'tool', toolCallId: 'x', name: 'navigate', content: 'Navigated' },
      { role: 'assistant', content: '쇼핑몰을 열었습니다.' },
    ];
    const { events, history } = await run(LONG, client, { history: earlier });

    expect(calls.map((c) => (isPlanner(c) ? 'plan' : isFinal(c) ? 'final' : /Do step (\d)/.exec(userText(c))![1]))).toEqual(['plan', '1', '1', '2', 'final']);
    // The planner and the final answer get no tools; the steps do.
    expect(calls[0].tools).toEqual([]);
    expect(calls.at(-1)!.tools).toEqual([]);
    expect(calls[1].tools.length).toBeGreaterThan(3);
    expect(userText(calls[0])).toContain('User: 쇼핑몰 열어줘');
    // Step 2 sees step 1's note, the earlier chat, and none of step 1's tool traffic.
    const step2 = calls[3];
    expect(step2.messages.map((m) => m.role)).toEqual(['system', 'user']);
    expect(userText(step2)).toContain('- Step 1: 표 완료: 3개 상품, 최저가 9,900원');
    expect(userText(step2)).toContain('1. [done] 상품 표 만들기\n2. [now] 가격 비교하기');
    expect(userText(step2)).toContain('Assistant: 쇼핑몰을 열었습니다.');
    expect(userText(calls.at(-1)!)).toContain('2. 가격 비교하기 — 최저가는 B 상품');

    expect(events.filter((e) => e.type === 'plan')).toEqual([expect.objectContaining({ steps: ['상품 표 만들기', '가격 비교하기'] })]);
    expect(events.filter((e) => e.type === 'step').map((e) => `${(e as { index: number }).index}:${(e as { status: string }).status}`)).toEqual(['0:running', '0:done', '1:running', '1:done']);
    // A step's closing reply is marked as that step's (the chat shows it in the plan).
    expect(events).toContainEqual(expect.objectContaining({ type: 'assistant', content: '최저가는 B 상품', step: 1 }));
    expect(events.filter((e) => e.type === 'done')).toEqual([{ type: 'done', reason: 'answer' }]);
    expect(history.slice(4)).toEqual([
      { role: 'user', content: `User request: ${LONG}\n(Done in steps:\n1. [done] 상품 표 만들기\n2. [done] 가격 비교하기)` },
      { role: 'assistant', content: '표를 만들고 가격을 비교했습니다.' },
    ]);
  });

  it('a step that cannot be done stops the plan and the answer says what is left', async () => {
    const { client, calls } = model((c) => {
      if (isPlanner(c)) return { content: '1. A\n2. B\n3. C' };
      if (isFinal(c)) return { content: 'B에서 막혔습니다.' };
      return { content: userText(c).includes('Do step 2 now') ? '**FAILED:** 버튼이 없습니다' : 'A 완료' };
    });
    const { events, history } = await run(LONG, client);
    expect(calls.filter((c) => !isPlanner(c) && !isFinal(c))).toHaveLength(2);
    expect(userText(calls.at(-1)!)).toContain('stopped early: step 2 could not be done');
    expect(userText(calls.at(-1)!)).toContain('2. B — failed: 버튼이 없습니다\n3. C — not done');
    expect(events).toContainEqual({ type: 'step', index: 1, status: 'failed', note: '버튼이 없습니다' });
    expect(history[0].content).toContain('2. [failed] B\n3. [not done] C');
  });

  it('runs as one task when the planner says ONE, fails, or the request is short', async () => {
    const one = model((c) => (isPlanner(c) ? { content: 'ONE' } : { content: 'done' }));
    const r1 = await run(LONG, one.client);
    expect(one.calls).toHaveLength(2);
    expect(r1.history.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(r1.history[0].content).toContain(`User request: ${LONG}`);
    expect(r1.events.filter((e) => e.type === 'plan')).toEqual([expect.objectContaining({ steps: [] })]);

    const broken = model((c) => (isPlanner(c) ? new Error('400 bad request') : { content: 'done' }));
    await run(LONG, broken.client);
    expect(broken.calls).toHaveLength(2);

    const short = model(() => ({ content: 'done' }));
    await run('이 페이지 요약해줘', short.client);
    await run(LONG, short.client, { split: false });
    expect(short.calls.some(isPlanner)).toBe(false);
  });

  it('stopping mid-plan ends without a final answer', async () => {
    const ctrl = new AbortController();
    const { client, calls } = model((c) => {
      if (isPlanner(c)) return { content: '1. A\n2. B' };
      ctrl.abort();
      return { content: 'A 완료' };
    });
    const { events, history } = await run(LONG, client, { signal: ctrl.signal });
    expect(calls.some(isFinal)).toBe(false);
    expect(events.at(-1)).toEqual({ type: 'done', reason: 'aborted' });
    expect(history[0].content).toContain('1. [not done] A');
  });
});

describe('captures of a run with no caller of its own', () => {
  const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

  it('are kept from one step of a plan to the next, and nothing in the run forgets them', async () => {
    forgetCaptures(undefined);
    await saveCapture(undefined, 'proof.png', PNG);
    const seen: boolean[] = [];
    const { client } = model((c) => {
      if (isPlanner(c)) return { content: LONG };
      seen.push(hasCaptures(undefined));
      return { content: isFinal(c) ? 'all done' : 'step done' };
    });

    await run(LONG, client);

    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(seen.every(Boolean)).toBe(true);
    // The top-level entry (the automation, the autopilot job) forgets them, not each sub-run.
    expect(hasCaptures(undefined)).toBe(true);
    forgetCaptures(undefined);
  });
});
