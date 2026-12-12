/**
 * run_steps, the pure part: which steps a run may hold, checking a list before anything runs,
 * when a run stops, and how its result reads. The steps themselves run through performAction,
 * the same path as a single call (see run-steps-tool.ts).
 */

export const RUN_STEPS = { min: 1, max: 10 } as const;

/** Page actions a run may hold. No navigation, evaluate_js, vault or identity fill, and no run inside a run. */
export const STEP_TOOLS = ['click', 'type', 'select_option', 'press_key', 'hover', 'scroll', 'wait'] as const;
export type StepTool = (typeof STEP_TOOLS)[number];

const SCROLL_DIRECTIONS = ['down', 'up', 'left', 'right'];

export interface PlannedStep {
  tool: StepTool;
  /** That tool's own arguments, as a single call takes them. */
  args: Record<string, unknown>;
}

export type StepsCheck = { ok: true; steps: PlannedStep[] } | { ok: false; error: string };

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isStepTool = (v: unknown): v is StepTool => typeof v === 'string' && (STEP_TOOLS as readonly string[]).includes(v);
const isRef = (v: unknown): boolean => (typeof v === 'number' && Number.isInteger(v) && v > 0) || (typeof v === 'string' && /^\s*\[?\d+\]?\s*$/.test(v));
const hasText = (v: unknown): boolean => typeof v === 'string' || typeof v === 'number';

/** What is wrong with one step's arguments, or '' when it can run. */
function argProblem(tool: StepTool, args: Record<string, unknown>): string {
  const needsRef = tool === 'click' || tool === 'type' || tool === 'select_option' || tool === 'hover';
  if (needsRef && !isRef(args.ref)) return `${tool} needs ref (an element number from the latest snapshot)`;
  if (tool === 'type' && !hasText(args.text)) return 'type needs text';
  if (tool === 'select_option' && (!hasText(args.option) || String(args.option) === '')) return 'select_option needs option';
  if (tool === 'press_key' && (typeof args.key !== 'string' || !args.key.trim())) return 'press_key needs key';
  if (tool === 'scroll' && !SCROLL_DIRECTIONS.includes(String(args.direction ?? '').toLowerCase())) return `scroll direction must be one of ${SCROLL_DIRECTIONS.join(', ')}`;
  return '';
}

function stepProblem(raw: unknown): string | PlannedStep {
  if (!isObject(raw)) return 'each step must be an object like { "tool": "click", "ref": 3 }';
  const { tool, ...args } = raw;
  if (!isStepTool(tool)) {
    const name = typeof tool === 'string' && tool ? `"${tool}"` : 'no tool';
    return `${name} cannot be a step of run_steps (it takes ${STEP_TOOLS.join(', ')}; call other tools on their own)`;
  }
  return argProblem(tool, args) || { tool, args };
}

/** Checks the whole list first: an invalid list runs nothing, and every problem is named by its step. */
export function validateSteps(raw: unknown): StepsCheck {
  if (!Array.isArray(raw)) return { ok: false, error: 'run_steps needs steps: an array of { tool, ...that tool\'s arguments }. Nothing was run.' };
  if (raw.length < RUN_STEPS.min) return { ok: false, error: `run_steps needs at least 1 step. Nothing was run.` };
  if (raw.length > RUN_STEPS.max) return { ok: false, error: `run_steps takes at most ${RUN_STEPS.max} steps (got ${raw.length}); split them into several calls. Nothing was run.` };
  const checked = raw.map(stepProblem);
  const problems = checked.flatMap((c, i) => (typeof c === 'string' ? [`Step ${i + 1}: ${c}.`] : []));
  if (problems.length) return { ok: false, error: `Nothing was run. ${problems.join(' ')}` };
  return { ok: true, steps: checked as PlannedStep[] };
}

export type StepStatus = 'done' | 'failed' | 'declined' | 'stopped' | 'not_run';

export interface StepOutcome {
  /** 1-based. */
  n: number;
  label: string;
  status: StepStatus;
  /** The action's message, or why it failed or was declined. */
  detail: string;
  /** The step moved the tab to another document. */
  navigated?: boolean;
  /** The page opened a JavaScript dialog during the step. */
  dialog?: boolean;
  /** A CAPTCHA or bot check is shown after the step. */
  captcha?: boolean;
}

/** The run ends after a step that failed, was declined or stopped by the user, moved the tab to another document or opened a dialog. */
export function stopsRun(o: StepOutcome): boolean {
  return o.status === 'failed' || o.status === 'declined' || o.status === 'stopped' || !!o.navigated || !!o.dialog || !!o.captcha;
}

const STATUS_WORD: Record<StepStatus, string> = { done: 'done', failed: 'failed', declined: 'declined', stopped: 'stopped by the user', not_run: 'not run' };

function outcomeLine(o: StepOutcome): string {
  if (o.status === 'not_run') return `${o.n}. not run — ${o.label}`;
  const why = o.navigated ? ' (the page moved to another document)' : o.dialog ? ' (opened a dialog)' : '';
  return `${o.n}. ${STATUS_WORD[o.status]} — ${o.label}: ${o.detail}${why}`;
}

export function outcomeLines(outcomes: readonly StepOutcome[]): string {
  return outcomes.map(outcomeLine).join('\n');
}

/** The first line of a run's result: how many steps were done and, when it stopped early, where and why. */
export function formatRunHead(outcomes: readonly StepOutcome[]): string {
  const total = outcomes.length;
  const done = outcomes.filter((o) => o.status === 'done').length;
  const stop = outcomes.find(stopsRun);
  if (!stop || (stop.n === total && stop.status === 'done')) return done === total ? `run_steps: all ${total} steps done.` : `run_steps: ${done} of ${total} steps done.`;
  return `run_steps: ${done} of ${total} steps done; ${stopWhere(stop)}.`;
}

const STOPPED_AT: Partial<Record<StepStatus, string>> = { declined: 'declined by the user', stopped: 'stopped by the user', failed: 'failed' };

/** Where and why a run ended early. */
function stopWhere(stop: StepOutcome): string {
  const at = STOPPED_AT[stop.status];
  if (at) return `stopped at step ${stop.n} (${at})`;
  return `stopped after step ${stop.n} (${stop.navigated ? 'the page moved to another document' : stop.captcha ? 'a CAPTCHA appeared' : 'a dialog opened'})`;
}

/** A part of a step's result (its requests, errors, brief text) marked with the step it came from. */
export function tagPart(n: number, part: string): string {
  return part ? `[step ${n}] ${part}` : '';
}
