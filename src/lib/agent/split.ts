// Long requests, step by step. The model first splits the request into steps; each step then
// runs in a fresh conversation that carries only the plan and short notes from the finished
// steps. A small local model's context never fills up with the earlier steps' page snapshots
// and tool results, so it does not lose the beginning of the request halfway through.
import type { ChatMessage } from '../providers/types';
import { buildSystemPrompt, chatWithRetry, runAgent, type AgentEvent, type RunOptions, type StepStatus } from './agent';
import { revisedRequest } from './guidance';
import { hasKorean } from './prompt';

export const MAX_PLAN_STEPS = 8;
/** A step's note as later steps and the final answer see it. */
const NOTE_CHARS = 600;

const LIST_LINE = /^\s*(?:\d{1,2}\s*[.)]|[-*•·]|\d{1,2}\s*단계|step\s*\d+)\s*\S/i;
const SEQUENCE = /그\s*다음|그런\s*다음|그러고\s*나서|그\s*후에?|이후에|마지막으로|끝나면|→|->|\b(?:then|after that|afterwards|finally|once (?:that'?s|it'?s) done)\b/gi;
/** Korean clauses that chain actions: "로그인하고 ", "들어가서 ", "누른 뒤 ", "담은 다음에" (not the particle "에서"). */
const CHAIN = /[가-힣](?:고|(?<!에)서|며)(?=[\s,])|[가-힣]\s*(?:뒤|후|다음)(?:에|엔)?(?=[\s,])/g;
/** A request of this many chained parts is planned; fewer fit one conversation. */
const LONG_PARTS = 4;
/** The same thing done over several items. */
const LOOP = /각각|하나씩|하나하나|차례로|마다|모든\s*\S+\s*(?:페이지|항목|상품|글|링크|탭|게시물)|\b(?:each|every|one by one)\b/i;

/**
 * Whether a request may be long enough to plan. Only a guess to save a planning call on short
 * requests: the planner itself answers ONE for a request that is a single small task.
 */
export function looksLong(text: string): boolean {
  const t = text.trim();
  if (t.length >= 150) return true;
  if (t.split('\n').filter((l) => LIST_LINE.test(l)).length >= 2) return true;
  if (t.length >= 15 && LOOP.test(t)) return true;
  const commas = hasKorean(t) ? 0 : (t.match(/,\s*/g)?.length ?? 0);
  return 1 + (t.match(SEQUENCE)?.length ?? 0) + (t.match(CHAIN)?.length ?? 0) + commas >= LONG_PARTS;
}

export const PLAN_SYSTEM = `You plan browser tasks for Palinurus, an assistant that operates the user's Chrome tab with tools (navigate, click, type, scroll, read the page, web search, show a table).
Split the user's request into the steps to do one after another. Each step is one short instruction, written in the language of the user's request (a Korean request gets Korean steps).
- 2 to ${MAX_PLAN_STEPS} steps. Several actions on the same page belong in one step (e.g. "fill in the login form and submit it").
- Keep every detail the user gave (names, numbers, text to type, which items) in the step that needs it.
- Only what the user asked for: no extra checks, and no step for writing the final answer (that happens after the steps).
- If the request is one small task (a few actions on one page, or a question about the page), reply with only: ONE
Reply with the numbered steps only, one per line ("1. …"), and nothing else.`;

/** The steps in a planner reply; empty when it is one task (or not a list at all). */
export function parsePlan(reply: string): string[] {
  const text = reply.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/```[\w-]*/g, '');
  const numbered: string[] = [];
  const bullets: string[] = [];
  for (const line of text.split('\n')) {
    const n = /^\s*(?:\*\*)?(?:\d{1,2}\s*[.):]|step\s*\d+\s*[.:)]?|\d{1,2}\s*단계\s*[.:)]?)\s*(?:\*\*)?\s*(.+)$/i.exec(line);
    const b = /^\s*[-*•]\s+(.+)$/.exec(line);
    const step = (n ?? b)?.[1].replace(/\*\*/g, '').trim();
    if (step) (n ? numbered : bullets).push(step);
  }
  // Sub-points under numbered steps are part of their step, not steps of their own.
  const steps = numbered.length ? numbered : bullets;
  if (steps.length < 2) return [];
  if (steps.length <= MAX_PLAN_STEPS) return steps;
  return [...steps.slice(0, MAX_PLAN_STEPS - 1), steps.slice(MAX_PLAN_STEPS - 1).join(' → ')];
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** The user's requests and the final answers so far, without the tool traffic, for context. */
export function earlierChat(history: ChatMessage[], max = 6): string {
  const out: string[] = [];
  for (const m of history) {
    if (m.role === 'user') {
      const i = m.content.lastIndexOf('User request:');
      if (i >= 0) out.push(`User: ${clip(m.content.slice(i + 'User request:'.length).replace(/\n\(Answer in Korean\.\)\s*$/, '').trim(), 400)}`);
    } else if (m.role === 'assistant' && !m.toolCalls?.length && m.content.trim()) {
      out.push(`Assistant: ${clip(m.content.trim(), 400)}`);
    }
  }
  return out.slice(-max).join('\n');
}

export interface PlanStep {
  text: string;
  status: StepStatus;
  note?: string;
}

function planLines(steps: PlanStep[], now?: number) {
  return steps.map((s, j) => {
    const mark = j === now ? '[now] ' : s.status === 'done' ? '[done] ' : s.status === 'failed' ? '[failed] ' : now == null ? '[not done] ' : '';
    return `${j + 1}. ${mark}${s.text}`;
  });
}

/** The request for step i, written after "User request:" in a fresh conversation. */
export function stepRequest(text: string, steps: PlanStep[], i: number, earlier: string): string {
  const notes = steps
    .map((s, j) => (j < i && s.note ? `- Step ${j + 1}: ${s.note}` : ''))
    .filter(Boolean)
    .join('\n');
  return [
    text,
    `(This request was split into ${steps.length} steps; each step runs in a fresh conversation.)`,
    `Plan:\n${planLines(steps, i).join('\n')}`,
    notes && `Notes from the finished steps:\n${notes}`,
    earlier && `Earlier in this chat:\n${earlier}`,
    `Do step ${i + 1} now: ${steps[i].text}`,
    'Do only this step, not the later ones. When it is done, reply without a tool call with a short note of what you did and what it gave. The later steps start fresh and cannot see this page, so copy into the note what the page now shows as the result (messages such as a welcome or an error, values, names, URLs) and anything the request asks you to report. Do not describe the next steps. If the step cannot be done, start the note with "FAILED:" and say why.',
  ]
    .filter(Boolean)
    .join('\n\n');
}

function results(steps: PlanStep[]) {
  return steps.map((s, j) => `${j + 1}. ${s.text} — ${s.status === 'done' ? s.note || 'done' : s.status === 'failed' ? `failed: ${s.note ?? ''}` : 'not done'}`).join('\n');
}

export function finalRequest(text: string, steps: PlanStep[], stopped?: string): string {
  return `User request: ${text}

You split this request into steps and worked through them${stopped ? `, but stopped early: ${stopped}` : ''}.
Results:
${results(steps)}

Now write the final answer to the user from these results: what was done and what was found. If some steps are not done, say which, so the user can ask you to continue. Do not call tools and do not mention element numbers.${hasKorean(text) ? '\n(Answer in Korean.)' : ''}`;
}

/** What stays in the chat's history: the request with the plan's outcome (no tool traffic). */
function compactTurn(text: string, steps: PlanStep[], revised = false): ChatMessage {
  const changed = revised ? '\n(The user then changed the rest of the work: the steps not done are void, and the changed request follows. Steps marked done stay done.)' : '';
  return { role: 'user', content: `User request: ${text}\n(Done in steps:\n${planLines(steps).join('\n')})${changed}` };
}

/**
 * A request the side panel was closed on before it finished, for the chat's history: a planned
 * request reaches the history only at its end, so without this "continue" would not know it.
 */
export function interruptedTurn(text: string, steps: PlanStep[] = []): ChatMessage {
  const plan = steps.length ? `\nPlan so far:\n${planLines(steps).join('\n')}` : '';
  return { role: 'user', content: `User request: ${text}\n(Stopped part way: the side panel was closed while this was running, so the page may be half done.)${plan}` };
}

/** "FAILED: …" at the very start (markup allowed); "실패:" when the model translated it. */
const FAILED = /^[\s*_`#>"'“-]*(?:FAILED|실패)[*_`]*\s*[:：][*_`]*\s*/i;

export interface TaskOptions extends RunOptions {
  /** The user's request as typed. */
  text: string;
  /** The user turn for a request: the current page, attachments and the request. */
  turn: (request: string) => Promise<ChatMessage>;
  /** Plan long requests and run them step by step (Settings, on by default). */
  split: boolean;
  /** The tab's address and title, for the planner. */
  page?: { url?: string; title?: string };
}

/**
 * Runs one chat request: as one task, or, when it looks long and the model plans it as
 * several steps, step by step. history is the chat's conversation; it gets the new turn.
 */
export async function runTask(opts: TaskOptions): Promise<void> {
  const { client, history, text, signal, onEvent } = opts;
  let steps: string[] = [];
  if (opts.split && looksLong(text)) {
    onEvent({ type: 'thinking' });
    const t0 = Date.now();
    try {
      const earlier = earlierChat(history);
      const page = opts.page?.url ? `Current tab: ${opts.page.title ? `${opts.page.title} — ` : ''}${opts.page.url}\n\n` : '';
      const res = await chatWithRetry(
        client,
        [
          { role: 'system', content: PLAN_SYSTEM },
          { role: 'user', content: `${earlier ? `Earlier in this chat:\n${earlier}\n\n` : ''}${page}Request: ${text}${hasKorean(text) ? '\n(Write the steps in Korean.)' : ''}` },
        ],
        [],
        signal,
      );
      steps = parsePlan(res.content);
      onEvent({ type: 'plan', steps, ms: Date.now() - t0, promptTokens: res.promptTokens, outputTokens: res.outputTokens });
    } catch {
      // Planning is a convenience: without a plan the request runs as one task.
      if (signal.aborted) return onEvent({ type: 'done', reason: 'aborted' });
    }
  }
  if (steps.length < 2) {
    history.push(await opts.turn(text));
    return runAgent(opts);
  }
  return runSteps(opts, steps);
}

async function runSteps(opts: TaskOptions, plan: string[]) {
  const { client, ctx, history, text, signal, onEvent } = opts;
  const steps: PlanStep[] = plan.map((s) => ({ text: s, status: 'pending' }));
  const earlier = earlierChat(history);
  let end: Extract<AgentEvent, { type: 'done' }> = { type: 'done', reason: 'answer' };
  let stopped: string | undefined;
  const set = (i: number, status: StepStatus, note?: string) => {
    steps[i].status = status;
    steps[i].note = note;
    onEvent({ type: 'step', index: i, status, note });
  };
  for (let i = 0; i < steps.length; i++) {
    if (signal.aborted) {
      end = { type: 'done', reason: 'aborted' };
      break;
    }
    set(i, 'running');
    const stepHistory: ChatMessage[] = [];
    let done: Extract<AgentEvent, { type: 'done' }> = { type: 'done', reason: 'error', error: 'The step did not finish.' };
    try {
      stepHistory.push(await opts.turn(stepRequest(text, steps, i, earlier)));
      await runAgent({
        ...opts,
        planned: true,
        history: stepHistory,
        onEvent: (e) => {
          if (e.type === 'done') done = e;
          else onEvent(e.type === 'assistant' || e.type === 'delta' ? { ...e, step: i } : e);
        },
      });
    } catch (e) {
      done = { type: 'done', reason: 'error', error: (e as Error).message };
    }
    // The user changed the task during this step: the rest of the plan is void, and the changed request is planned afresh.
    const revision = opts.guidance?.takeRevision();
    if (revision) {
      set(i, 'pending', hasKorean(text) ? '지시 변경으로 중단' : 'stopped: the task was changed');
      history.push(compactTurn(text, steps, true));
      return runTask({ ...opts, text: revisedRequest(revision) });
    }
    if (done.reason === 'answer') {
      const last = stepHistory[stepHistory.length - 1];
      const answer = last?.role === 'assistant' ? last.content.trim() : '';
      if (FAILED.test(answer)) {
        set(i, 'failed', clip(answer.replace(FAILED, ''), NOTE_CHARS));
        stopped = `step ${i + 1} could not be done`;
        break;
      }
      set(i, 'done', clip(answer, NOTE_CHARS));
      if (opts.waitIfPaused && i + 1 < steps.length) {
        const paused = await opts.waitIfPaused();
        if (paused) {
          if (!paused.resumed || signal.aborted) {
            end = { type: 'done', reason: 'aborted' };
            break;
          }
          if (ctx.memo) {
            ctx.memo.tabId = undefined;
            ctx.memo.text = undefined;
          }
          if (paused.note?.trim()) {
            const userNote = `User note: ${clip(paused.note.trim(), 200)}`;
            const base = steps[i].note ? `${clip(steps[i].note!, Math.max(100, NOTE_CHARS - userNote.length - 1))}\n` : '';
            set(i, 'done', `${base}${userNote}`);
          }
        }
      }
      continue;
    }
    if (done.reason === 'aborted') {
      set(i, 'pending');
      end = done;
      break;
    }
    if (done.reason === 'declined') {
      set(i, 'failed', hasKorean(text) ? '사용자가 거부함' : 'declined by the user');
      end = done;
      break;
    }
    if (done.reason === 'max-steps' || done.reason === 'repeating') {
      const why = done.reason === 'max-steps' ? `reached the limit of ${opts.maxSteps} actions` : 'kept repeating the same action with the same result';
      set(i, 'failed', why);
      stopped = `step ${i + 1} ${why}`;
      end = done;
      break;
    }
    set(i, 'failed', done.error);
    end = done;
    break;
  }
  history.push(compactTurn(text, steps));
  // A stop or an error (often the model server itself) ends here; the plan shows how far it got.
  if (end.reason === 'aborted' || end.reason === 'error' || end.reason === 'declined') return onEvent(end);
  if (signal.aborted) return onEvent({ type: 'done', reason: 'aborted' });
  onEvent({ type: 'thinking' });
  const t0 = Date.now();
  try {
    const onDelta = opts.stream !== false ? (d: { text?: string; reasoning?: string }) => onEvent({ type: 'delta', ...d }) : undefined;
    const latest = opts.refresh ? await opts.refresh(ctx) : ctx;
    const res = await chatWithRetry(
      client,
      [{ role: 'system', content: buildSystemPrompt(latest) }, { role: 'user', content: finalRequest(text, steps, stopped) }],
      [],
      signal,
      onDelta,
      () => onEvent({ type: 'thinking' }),
    );
    const content = res.content.trim() || results(steps);
    history.push({ role: 'assistant', content });
    onEvent({
      type: 'assistant',
      content,
      reasoning: res.reasoning,
      toolCalls: [],
      ms: Date.now() - t0,
      promptTokens: res.promptTokens,
      outputTokens: res.outputTokens,
      ttftMs: res.ttftMs,
      evalMs: res.evalMs,
    });
  } catch (e) {
    if (signal.aborted) return onEvent({ type: 'done', reason: 'aborted' });
    return onEvent({ type: 'done', reason: 'error', error: (e as Error).message });
  }
  onEvent(end);
}
