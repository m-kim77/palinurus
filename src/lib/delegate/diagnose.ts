/**
 * Stuck diagnosis (§4.8): one question, once, to the same model after a run that did not finish. It
 * does not ask the model to try again, gives it no tools, and does not take its answer on trust: the
 * record's own evidence (failed calls, repeats, calls of tools it was never offered) goes beside it.
 * Not tied to delegated runs: a chat run is described with the same DiagRun.
 *
 * What the model says in its own words (the wording of `needed`, the `note`) is kept apart, in
 * `LocalOnlyNotes`: it can be shown to the user in the panel but is not part of `blocked_by`, the
 * report, the title or the link. `blocked_by` holds only closed values and Palinurus's own data.
 */
import { REPEAT_LIMIT } from '../agent/repeat';
import { maskFreeText } from '../mask/text';
import { errorLine } from './errors';
import { HIDDEN } from './mask';
import { cut, offeredSet, safeToolName, UNOFFERED_TOOL } from './sanitize';
import type { DelegateOutcome, DelegateReason, DelegateRecord, TimeoutScope } from './types';

export const BLOCKED_KINDS = ['missing-tool', 'tool-misuse', 'site', 'needs-user', 'model', 'unknown'] as const;
export type BlockedKind = (typeof BLOCKED_KINDS)[number];

/** What a missing tool was needed for: a closed list, so it can go into a report. */
export const NEEDED_CATEGORIES = ['save-file', 'download', 'upload', 'file-picker', 'iframe', 'canvas', 'new-window', 'popup', 'clipboard', 'drag-and-drop', 'keyboard-shortcut', 'permission-prompt', 'login', 'captcha', 'other'] as const;
export type NeededCategory = (typeof NEEDED_CATEGORIES)[number];

/** The category as people read it: "save file". */
export const categoryLabel = (c: NeededCategory): string => c.replace(/-/g, ' ');

/** What the diagnosis needs of one tool call. */
export interface DiagStep {
  n: number;
  tool: string;
  /** Unset while the call was still running. */
  ok?: boolean;
  /** The error text of a failed call. It is never passed on as it is (see errors.ts). */
  error?: string;
  /** The call's arguments as kept (masked); compared to see a call repeated. */
  args?: Record<string, unknown>;
}

/** A finished run as the diagnosis sees it: a delegated run's record and a chat run both fit. */
export interface DiagRun {
  reason?: DelegateReason;
  outcome?: DelegateOutcome;
  timeoutScope?: TimeoutScope;
  /** A planned step of a long task failed (a chat run has no outcome to say so). */
  planFailed?: boolean;
  /** The tools Palinurus offered the model, also those added later. */
  offeredTools: string[];
  steps: DiagStep[];
}

export type Evidence =
  | { type: 'failed-call'; n: number; tool: string; /** A fixed error code; null: the line was left out. */ text: string | null }
  | { type: 'repeated'; n: number; tool: string; count: number }
  | { type: 'unoffered-tool'; n: number; tool: string };

/** What `blocked_by` holds: closed values and step numbers only. No text of the model's or the page's. */
export interface BlockedBy {
  kind: BlockedKind;
  /** Only for missing-tool. */
  needed: NeededCategory | null;
  /** The step the run got stuck at. */
  where: number | null;
  evidence: Evidence[];
}

/**
 * The model's own words, for the user to read in the panel. NOT part of the report, its title or its link.
 * `note`, `neededText` and `unofferedTools` are model output: render them as plain text (never as HTML or
 * Markdown) and keep them out of every MCP view (`blocked_by`, `detail: "answer"` and the others).
 */
export interface LocalOnlyNotes {
  neededText: string;
  note: string;
  /** The names the model used for calls of tools it was not offered (masked). Never in the report. */
  unofferedTools: string[];
}

export const LOCAL_NEEDED_CHARS = 200;
export const LOCAL_NOTE_CHARS = 400;
/** How many pieces of each kind of evidence are kept. */
export const MAX_FAILED_EVIDENCE = 6;
export const MAX_REPEAT_EVIDENCE = 3;
export const MAX_UNOFFERED_EVIDENCE = 5;
/** The latest calls that the question lists. */
export const QUESTION_STEPS = 40;

export function diagRunOf(r: DelegateRecord): DiagRun {
  const offered = new Set(r.offeredTools);
  for (const c of r.toolsChanges) {
    for (const t of c.added) offered.add(t);
  }
  return {
    ...(r.reason ? { reason: r.reason } : {}),
    ...(r.outcome ? { outcome: r.outcome } : {}),
    ...(r.timeoutScope ? { timeoutScope: r.timeoutScope } : {}),
    ...(r.plan?.some((p) => p.status === 'failed') ? { planFailed: true } : {}),
    offeredTools: [...offered],
    steps: r.steps.map((s) => ({ n: s.n, tool: s.tool, args: s.args, ...(s.ok !== undefined ? { ok: s.ok } : {}), ...(s.ok === false && s.result != null ? { error: s.result } : {}) })),
  };
}

/**
 * Whether the run is asked at all (§4.8: "outcome is not complete"):
 * - stopped (`aborted`) and declined runs are not stuck, so no;
 * - `needs-user`, and a timeout of an unanswered approval or help question, are waits for a person, so no;
 * - an outcome of partial, failed or unverified: yes; complete: no;
 * - no outcome (a chat run): max-steps, repeating, error and an execution timeout: yes. An `answer` counts as
 *   unfinished only when something shows it: a planned step failed, or the last call failed. §4.7.2 says a
 *   model's own claim of being done is not a result, but asking after every chat answer would cost a call each time.
 */
export function shouldDiagnose(run: Pick<DiagRun, 'reason' | 'outcome' | 'timeoutScope' | 'planFailed'> & { steps?: readonly Pick<DiagStep, 'ok'>[] }): boolean {
  const { reason, outcome } = run;
  if (reason === 'aborted' || reason === 'declined' || reason === 'needs-user') return false;
  if (reason === 'timeout' && (run.timeoutScope === 'approval' || run.timeoutScope === 'user')) return false;
  // An answer the harness could not verify is asked about only when something shows it stalled, as in chat:
  // asking after every unverified answer would cost a call and show a report button on most delegated runs.
  const answerStalled = run.planFailed === true || run.steps?.at(-1)?.ok === false;
  if (outcome === 'unverified' && reason === 'answer') return answerStalled;
  if (outcome) return outcome !== 'complete';
  if (reason === 'answer') return answerStalled;
  return reason != null;
}

/** The question for the model. The record's own errors are in it so the model need not remember them. */
export function buildDiagnosisQuestion(run: DiagRun, mask: (s: string) => string = maskFreeText): string {
  const offered = offeredSet(run.offeredTools);
  const lines = run.steps.slice(-QUESTION_STEPS).map((s) => {
    const state = s.ok === undefined ? 'no result' : s.ok ? 'ok' : `FAILED: ${cut(mask(s.error ?? '').replace(/\s+/g, ' ').trim(), 160)}`;
    return `${s.n}. ${safeToolName(s.tool, offered)} → ${state}`;
  });
  return [
    'The task stopped before it was verified as done. Do not continue the task and do not call any tool: you have none now. Only say what got in the way.',
    '',
    `Tools you were offered: ${[...offered].join(', ') || '(none)'}.`,
    `It ended: ${run.reason ?? 'unknown'}${run.outcome ? `, outcome ${run.outcome}` : ''}.`,
    lines.length ? `The latest calls:\n${lines.join('\n')}` : 'You made no tool calls.',
    '',
    'Answer with one JSON object and nothing else:',
    '{"kind": "...", "needed": "...", "needed_text": "...", "where": 0, "note": "..."}',
    '- kind: one of missing-tool (you needed a tool you were not offered), tool-misuse (the tool exists but your use of it failed), site (the site blocked you: login, block, error page), needs-user (a person had to help), model (you did not understand the task), unknown.',
    `- needed: only for missing-tool: what the missing tool was for, exactly one of ${NEEDED_CATEGORIES.join(', ')}. Otherwise "".`,
    '- needed_text: only for missing-tool: one line in your own words naming the action you needed (for example "save a screenshot to a file and attach it to an upload field"). Otherwise "".',
    '- where: the number of the step you got stuck at, or 0 if none.',
    '- note: one or two sentences. Do not copy page text, addresses or values you typed.',
    'needed_text and note are shown only to the user on this computer; they are not sent anywhere.',
  ].join('\n');
}

const FENCE = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i;

/** The model's answer as a JSON object, or null. The whole answer must be that object (one code fence around it is fine). */
function asObject(text: string): Record<string, unknown> | null {
  let body = text.trim();
  const fenced = FENCE.exec(body);
  if (fenced) body = fenced[1].trim();
  if (!body.startsWith('{') || !body.endsWith('}')) return null;
  try {
    const v: unknown = JSON.parse(body);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A category from the closed list: "Save file", "save_file" and "save-file" are the same; anything else is "other". */
export function parseCategory(v: unknown): NeededCategory {
  if (typeof v !== 'string') return 'other';
  const key = v.trim().toLowerCase().replace(/[\s_]+/g, '-');
  return (NEEDED_CATEGORIES as readonly string[]).includes(key) ? (key as NeededCategory) : 'other';
}

export interface ParsedAnswer {
  blocked: Pick<BlockedBy, 'kind' | 'needed' | 'where'>;
  local: Omit<LocalOnlyNotes, 'unofferedTools'>;
}

const oneLine = (s: string, max: number) => cut(s.replace(/\s+/g, ' ').trim(), max);

/**
 * The model's answer by the fixed shape, or null when it does not follow it: an unknown kind, a
 * `where` that is not a step number, a `needed_text` or `note` that is not a string. `needed` is
 * kept only for missing-tool, and a value outside the list becomes "other"; the free wording of
 * `needed` and the note go to the local-only notes, and are dropped for other kinds.
 */
export function parseDiagnosis(text: string, mask: (s: string) => string = maskFreeText): ParsedAnswer | null {
  const o = asObject(text);
  if (!o) return null;
  const kind = o.kind;
  if (typeof kind !== 'string' || !(BLOCKED_KINDS as readonly string[]).includes(kind)) return null;
  const whereRaw = o.where ?? 0;
  if (typeof whereRaw !== 'number' || !Number.isInteger(whereRaw) || whereRaw < 0) return null;
  const noteRaw = o.note ?? '';
  const textRaw = o.needed_text ?? '';
  if (typeof noteRaw !== 'string' || typeof textRaw !== 'string') return null;
  const missing = kind === 'missing-tool';
  const needed = missing ? parseCategory(o.needed) : null;
  // An older style answer puts the wording in `needed`: it is the model's own words, so it stays local.
  const wording = textRaw || (typeof o.needed === 'string' && needed === 'other' ? o.needed : '');
  return {
    blocked: { kind: kind as BlockedKind, needed, where: whereRaw > 0 ? whereRaw : null },
    local: { neededText: missing ? oneLine(mask(wording), LOCAL_NEEDED_CHARS) : '', note: oneLine(mask(noteRaw), LOCAL_NOTE_CHARS) },
  };
}

export interface DiagnoseOptions {
  /** Hides known secrets in what is quoted to the model. */
  mask?: (s: string) => string;
}

/** Whether a call's arguments can be compared: a hidden or cut value may stand for different real ones. */
function comparable(args: Record<string, unknown> | undefined): boolean {
  const ok = (v: unknown, depth: number): boolean => {
    if (depth > 4) return false;
    if (typeof v === 'string') return v !== HIDDEN && !v.endsWith('…');
    if (Array.isArray(v)) return v.every((x) => ok(x, depth + 1));
    if (v && typeof v === 'object') return Object.values(v).every((x) => ok(x, depth + 1));
    return true;
  };
  return ok(args ?? {}, 0);
}

/** The names the model gave to calls of tools it was not offered, for the user's eyes only. */
export function unofferedNames(run: DiagRun, mask: (s: string) => string = maskFreeText): string[] {
  const offered = offeredSet(run.offeredTools);
  const names = run.steps.filter((s) => !offered.has(s.tool)).map((s) => cut(mask(String(s.tool)).replace(/\s+/g, ' ').trim(), 64));
  return [...new Set(names)].slice(0, MAX_UNOFFERED_EVIDENCE);
}

/** What the record itself shows, whatever the model says. */
export function evidenceOf(run: DiagRun, where: number | null = null, opts: DiagnoseOptions = {}): Evidence[] {
  const offered = offeredSet(run.offeredTools);
  const name = (t: string) => safeToolName(t, offered);
  const failed: Evidence[] = run.steps
    .filter((s) => s.ok === false)
    .map((s) => ({ type: 'failed-call' as const, n: s.n, tool: name(s.tool), text: errorLine(s.error) }));
  const latest = failed.slice(-MAX_FAILED_EVIDENCE);
  const atWhere = failed.find((e) => e.n === where);
  const failedKept = (atWhere && !latest.includes(atWhere) ? [atWhere, ...latest.slice(1)] : latest).sort((a, b) => a.n - b.n);

  // Calls with a hidden or cut value are never called the same: their real values may differ.
  const key = (s: DiagStep) => (comparable(s.args) ? `${s.tool}\u0000${JSON.stringify(s.args ?? {})}\u0000${s.ok}` : `unique\u0000${s.n}`);
  const repeated: Evidence[] = [];
  for (let i = 0; i < run.steps.length; ) {
    let j = i + 1;
    while (j < run.steps.length && key(run.steps[j]) === key(run.steps[i])) j++;
    if (j - i >= REPEAT_LIMIT) repeated.push({ type: 'repeated', n: run.steps[i].n, tool: name(run.steps[i].tool), count: j - i });
    i = j;
  }

  const unoffered: Evidence[] = run.steps.filter((s) => !offered.has(s.tool)).map((s) => ({ type: 'unoffered-tool' as const, n: s.n, tool: UNOFFERED_TOOL }));

  return [...unoffered.slice(0, MAX_UNOFFERED_EVIDENCE), ...failedKept, ...repeated.slice(-MAX_REPEAT_EVIDENCE)];
}

export interface AskReply {
  text: string;
  usage?: { ms?: number; promptTokens?: number; outputTokens?: number };
}

export interface Diagnosis {
  blockedBy: BlockedBy;
  /** The model's own words: for the panel only, never part of the report. */
  local: LocalOnlyNotes;
  /** What the one question cost, to be added to the run's usage (§6.1). */
  usage: { modelCalls: number; modelMs: number; promptTokens: number; outputTokens: number };
}

/**
 * Asks once, if the run is one to ask about, and returns the blocked_by. Null: not asked (finished
 * well, stopped, declined, waiting for a person). An answer that does not follow the shape, or no
 * answer, is `unknown` with the record's evidence; the model is not asked again.
 */
export async function diagnose(run: DiagRun, ask: (question: string) => Promise<AskReply>, opts: DiagnoseOptions = {}): Promise<Diagnosis | null> {
  if (!shouldDiagnose(run)) return null;
  let reply: AskReply | null = null;
  try {
    reply = await ask(buildDiagnosisQuestion(run, opts.mask));
  } catch (e) {
    // The message of the error may carry an address or page text: only its kind is logged.
    console.warn('[palinurus] the stuck-diagnosis question failed:', e instanceof Error ? e.name : typeof e);
  }
  const parsed = reply && typeof reply.text === 'string' ? parseDiagnosis(reply.text, opts.mask) : null;
  // The model picks `where`: only a step the record has counts.
  const where = parsed && parsed.blocked.where !== null && run.steps.some((s) => s.n === parsed.blocked.where) ? parsed.blocked.where : null;
  const blockedBy: BlockedBy = parsed
    ? { ...parsed.blocked, where, evidence: evidenceOf(run, where, opts) }
    : { kind: 'unknown', needed: null, where: null, evidence: evidenceOf(run, null, opts) };
  const usage = reply?.usage;
  return {
    blockedBy,
    local: { ...(parsed?.local ?? { neededText: '', note: '' }), unofferedTools: unofferedNames(run, opts.mask) },
    usage: { modelCalls: reply ? 1 : 0, modelMs: usage?.ms ?? 0, promptTokens: usage?.promptTokens ?? 0, outputTokens: usage?.outputTokens ?? 0 },
  };
}

/** What `detail: "answer"` carries of blocked_by (§4.8): the kind and the category. Nothing the model or the page wrote. */
export function blockedByAnswerView(b: BlockedBy): Pick<BlockedBy, 'kind' | 'needed'> {
  return { kind: b.kind, needed: b.needed };
}

/** What `blocked_by` carries on a record (§4.8): closed values and step numbers only; the model's `note` stays local. */
export function blockedByView(b: BlockedBy): BlockedBy {
  return { kind: b.kind, needed: b.needed, where: b.where, evidence: b.evidence };
}
