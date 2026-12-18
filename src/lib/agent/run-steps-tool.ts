/**
 * run_steps and fill_form: several page actions in one call. Each action goes through
 * performAction, exactly the path of a single call (site limit, risky-action question or auto-allow,
 * secrets, recorded step, network/console attribution); only the page snapshot is taken once, at the end.
 */
import { extrasLines, performAction, stepWord, type ActionResult } from './action';
import { fieldCall, fieldLines, formatFillHead, validateFields, type FieldMeta, type FieldOutcome, type PlannedField } from './fill-form';
import { formatRunHead, outcomeLines, stopsRun, tagPart, validateSteps, type PlannedStep, type StepOutcome } from './run-steps';
import { MASK, type Step } from './steps';
import { describeCall } from './tool-labels';
import { captchaShown, checkCaptcha } from './captcha-check';
import { withLatestPolicy } from './live-policy';
import { runTimed } from './timed-action';
import type { ToolContext, ToolOutput } from './tools';

/**
 * The page after a batch: changed lines against the snapshot before it, or the whole page (after a
 * navigation). `acted`: a step got past its checks, so the page is held to the site limit once more.
 */
export type PageAfter = (ctx: ToolContext, prefix: string, allowDelta: boolean, acted: boolean) => Promise<ToolOutput>;

/** What the steps that ran leave for the result besides their lines. */
interface Collected {
  steps: Step[];
  secrets: string[];
  extras: string[];
  /** A step got past the checks before it (it was not refused or declined). */
  acted: boolean;
}

const emptyCollected = (): Collected => ({ steps: [], secrets: [], extras: [], acted: false });

/** Adds what one action left (its recorded step, a typed secret, its tagged notes) to the batch. */
function collect(into: Collected, n: number, r: ActionResult): Collected {
  const step = 'step' in r && r.step ? [r.step] : [];
  const secret = r.status === 'done' && r.secretValue ? [r.secretValue] : [];
  const extras = r.status === 'done' ? extrasLines(r.extras).map((p) => tagPart(n, p)) : [];
  const acted = into.acted || (r.status !== 'refused' && r.status !== 'declined' && r.status !== 'aborted');
  return { steps: [...into.steps, ...step], secrets: [...into.secrets, ...secret], extras: [...into.extras, ...extras], acted };
}

/** The label of an action in a result line; a typed secret never shows. */
function labelOf(tool: string, args: Record<string, unknown>, secret: boolean): string {
  return describeCall(tool, secret ? { ...args, text: MASK } : args);
}

const DECLINED_TAIL = 'The user declined it: it was not done, and the steps after it were not run. Do not retry it or look for another way to do it; tell the user.';

function outcomeOf(n: number, step: PlannedStep, r: ActionResult): StepOutcome {
  // Text of a step that did not go through is never shown: it may be a password not yet known as one.
  const label = labelOf(step.tool, step.args, r.status !== 'done' || !!r.secretValue);
  if (r.status === 'done') return { n, label, status: 'done', detail: r.msg, ...(r.navigated ? { navigated: true } : {}), ...(r.extras.dialogNotes.length ? { dialog: true } : {}) };
  if (r.status === 'declined') return { n, label, status: 'declined', detail: r.msg };
  if (r.status === 'aborted') return { n, label, status: 'stopped', detail: r.msg };
  return { n, label, status: 'failed', detail: r.msg };
}

interface BatchFlags {
  navigated: boolean;
  declined: boolean;
  failed: boolean;
  /** The user pressed Stop while a step waited. */
  stopped: boolean;
  label: string;
}

/** What the steps that ran leave in the result: the recorded steps and typed secrets. */
function batchRecord(got: Collected, label: string): Partial<ToolOutput> {
  return { ...(got.steps.length ? { steps: got.steps } : {}), ...(got.secrets.length ? { secretValues: got.secrets, label } : {}) };
}

/** A batch result's page part and flags, shared by run_steps and fill_form. */
async function finish(ctx: ToolContext, pageAfter: PageAfter, body: string, got: Collected, flags: BatchFlags): Promise<ToolOutput> {
  // After Stop the run is over: the page is not read again.
  if (flags.stopped) return { text: [body, ...got.extras].filter(Boolean).join('\n'), error: true, aborted: true, ...batchRecord(got, flags.label) };
  // Only a visible help card pauses the clock. The probe itself can hang on a frozen tab.
  const timedRun = await runTimed(ctx, stepWord('get_page'), async (run, clock) => {
    const captcha = run.signal?.aborted || flags.declined ? '' : await checkCaptcha(run, clock);
    run.signal?.throwIfAborted();
    const prefix = [body, ...got.extras, captcha].filter(Boolean).join('\n');
    return pageAfter(await withLatestPolicy(run), prefix, !flags.navigated, got.acted);
  });
  if ('out' in timedRun) return { ...timedRun.out, text: [body, ...got.extras, timedRun.out.text].filter(Boolean).join('\n'), ...batchRecord(got, flags.label) };
  const page = timedRun.value;
  return {
    ...page,
    ...(flags.failed || flags.declined ? { error: true } : {}),
    ...(flags.declined ? { declined: true } : {}),
    ...batchRecord(got, flags.label),
  };
}

/** run_steps: the steps in order; the run stops after a step that failed, was declined, moved the page or opened a dialog. */
export async function runStepsTool(args: Record<string, unknown>, ctx: ToolContext, pageAfter: PageAfter): Promise<ToolOutput> {
  const check = validateSteps(args.steps);
  if (!check.ok) return { text: check.error, error: true };
  const total = check.steps.length;
  let got = emptyCollected();
  const outcomes: StepOutcome[] = [];
  let ended: StepOutcome | undefined;
  for (const [i, step] of check.steps.entries()) {
    const n = i + 1;
    if (ended || ctx.signal?.aborted) {
      outcomes.push({ n, label: labelOf(step.tool, step.args, true), status: 'not_run', detail: '' });
      continue;
    }
    const r = await performAction(step.tool, step.args, ctx, { logLabel: `run_steps ${n}/${total}: ${labelOf(step.tool, step.args, true)}`, trackDocument: true, stepNote: `step ${n} of ${total} of run_steps` });
    got = collect(got, n, r);
    if (r.status === 'stopped') return { text: `${formatRunHead([...outcomes, { n, label: labelOf(step.tool, step.args, true), status: 'failed', detail: r.msg }])}\n${r.msg}`, error: true, fatal: true, ...(got.steps.length ? { steps: got.steps } : {}) };
    // The tab did not answer: the page is not read again (it would hang too); the steps after it are not run.
    if (r.status === 'failed' && r.timedOut) return timedOutRun(check.steps, n, r, outcomes, got);
    if (r.status === 'failed' && r.fatal) return { text: `Error: ${r.msg}`, error: true, fatal: true, ...(got.steps.length ? { steps: got.steps } : {}) };
    let outcome = outcomeOf(n, step, r);
    if (n < total && outcome.status === 'done' && !stopsRun(outcome)) {
      const probe = await runTimed(ctx, stepWord('get_page'), (run) => captchaShown(run.browser));
      if ('out' in probe) return { ...probe.out, ...batchRecord(got, describeCall('run_steps', args)) };
      if (probe.value) outcome = { ...outcome, captcha: true };
    }
    outcomes.push(outcome);
    if (stopsRun(outcome)) ended = outcome;
  }
  const declined = ended?.status === 'declined';
  const body = [formatRunHead(outcomes), outcomeLines(outcomes), declined ? `Step ${ended!.n}: ${DECLINED_TAIL}` : ''].filter(Boolean).join('\n');
  const label = `${describeCall('run_steps', args)}`;
  return finish(ctx, pageAfter, body, got, { navigated: outcomes.some((o) => o.navigated), declined, failed: ended?.status === 'failed', stopped: ended?.status === 'stopped', label });
}

/** run_steps ended by a step that timed out: what ran, where it stopped, and the unconfirmed outcome of that step. */
function timedOutRun(steps: readonly PlannedStep[], n: number, r: Extract<ActionResult, { status: 'failed' }>, done: StepOutcome[], got: Collected): ToolOutput {
  const rest = steps.slice(n).map((s, i): StepOutcome => ({ n: n + i + 1, label: labelOf(s.tool, s.args, true), status: 'not_run', detail: '' }));
  const outcomes: StepOutcome[] = [...done, { n, label: labelOf(steps[n - 1].tool, steps[n - 1].args, true), status: 'failed', detail: r.msg }, ...rest];
  return { text: `${formatRunHead(outcomes)}\n${outcomeLines(outcomes)}\nStep ${n} is unconfirmed: it may or may not have been done.`, error: true, timedOut: true, ...(got.steps.length ? { steps: got.steps } : {}) };
}

async function fieldMeta(ctx: ToolContext, ref: number): Promise<FieldMeta> {
  const b = ctx.browser;
  if (typeof b.fieldState !== 'function') return { found: true, tag: 'input', inputType: 'text', role: 'textbox' };
  return b.fieldState(ref).catch(() => ({ found: false }) as FieldMeta);
}

interface FieldRun {
  outcome: FieldOutcome;
  result?: ActionResult;
}

async function fillOne(ctx: ToolContext, field: PlannedField, n: number, total: number): Promise<FieldRun> {
  const meta = await runTimed(ctx, stepWord('get_page'), (run) => fieldMeta(run, field.ref));
  if ('out' in meta && meta.out.aborted) return {
    outcome: { ref: field.ref, status: 'stopped', detail: meta.out.text },
    result: { status: 'aborted', msg: meta.out.text },
  };
  if ('out' in meta) return {
    outcome: { ref: field.ref, status: 'failed', detail: meta.out.text },
    result: { status: 'failed', timedOut: true, msg: meta.out.text },
  };
  const call = fieldCall(field, meta.value);
  if ('error' in call) return { outcome: { ref: field.ref, status: 'failed', detail: call.error } };
  if ('already' in call) return { outcome: { ref: field.ref, status: 'unchanged', detail: call.already } };
  const r = await performAction(call.tool, call.args, ctx, { logLabel: `fill_form ${n}/${total}: [${field.ref}]`, trackDocument: true, stepNote: `field ${n} of ${total} of fill_form` });
  if (r.status === 'done') return { result: r, outcome: { ref: field.ref, status: 'done', detail: r.msg } };
  const status = r.status === 'declined' ? 'declined' : r.status === 'aborted' ? 'stopped' : 'failed';
  return { result: r, outcome: { ref: field.ref, status, detail: r.msg } };
}

/** fill_form: every field is tried; a failed one does not stop the others. A decline or a page change stops what is left. */
export async function fillFormTool(args: Record<string, unknown>, ctx: ToolContext, pageAfter: PageAfter): Promise<ToolOutput> {
  const check = validateFields(args.fields, { vault: !!ctx.vault?.length || !!ctx.hasVault || !!ctx.vaultLocked });
  if (!check.ok) return { text: check.error, error: true };
  const total = check.fields.length;
  let got = emptyCollected();
  const outcomes: FieldOutcome[] = [];
  let stopNote = '';
  for (const [i, field] of check.fields.entries()) {
    if (stopNote || ctx.signal?.aborted) {
      outcomes.push({ ref: field.ref, status: 'not_run', detail: '' });
      continue;
    }
    const { outcome, result } = await fillOne(ctx, field, i + 1, total);
    if (result) got = collect(got, i + 1, result);
    if (result?.status === 'failed' && result.timedOut) return { text: result.msg, error: true, timedOut: true, ...(got.steps.length ? { steps: got.steps } : {}) };
    if (result?.status === 'stopped' || (result?.status === 'failed' && result.fatal)) return { text: result.msg, error: true, fatal: true, ...(got.steps.length ? { steps: got.steps } : {}) };
    outcomes.push(outcome);
    if (outcome.status === 'declined') stopNote = `[${field.ref}]: ${DECLINED_TAIL.replace('the steps', 'the fields')}`;
    else if (outcome.status === 'stopped') stopNote = `The user stopped the run at [${field.ref}]; the fields after it were not tried.`;
    else if (result?.status === 'done' && result.navigated) stopNote = `The page moved to another document after [${field.ref}]; the fields after it were not tried.`;
    else if (result?.status === 'done' && result.extras.dialogNotes.length) stopNote = `A dialog opened after [${field.ref}]; the fields after it were not tried.`;
    else if (result?.status === 'done' && i + 1 < total) {
      const probe = await runTimed(ctx, stepWord('get_page'), (run) => captchaShown(run.browser));
      if ('out' in probe) return { ...probe.out, ...batchRecord(got, describeCall('fill_form', args)) };
      if (probe.value) stopNote = `A CAPTCHA appeared after [${field.ref}]; the fields after it were not tried.`;
    }
  }
  const declined = outcomes.some((o) => o.status === 'declined');
  const stopped = outcomes.some((o) => o.status === 'stopped');
  const body = [formatFillHead(outcomes), fieldLines(outcomes), stopNote].filter(Boolean).join('\n');
  return finish(ctx, pageAfter, body, got, { navigated: !!stopNote && !declined && !stopped, declined, failed: outcomes.some((o) => o.status === 'failed'), stopped, label: describeCall('fill_form', args) });
}
