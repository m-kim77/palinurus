/**
 * AgentEvent → run record (§5). Pure: each function returns a new record. Everything that enters
 * goes through the run's mask and is cut to the kept sizes, so the record never holds a secret.
 */
import type { AgentEvent } from '../agent/agent';
import type { TableData } from '../agent/table';
import type { ToolOutput } from '../agent/tools';
import { MASK } from '../agent/steps';
import { describeCall } from '../agent/tool-labels';
import type { ToolCall } from '../providers/types';
import { clip, type RecordMask } from './mask';
import {
  ANSWER_CHARS,
  CELL_CHARS,
  ERROR_CHARS,
  KEPT_HEAD_STEPS,
  KEPT_NOTES,
  KEPT_RESULT_CHARS,
  KEPT_STEPS,
  KEPT_TABLES,
  NOTE_CHARS,
  TABLE_ROWS,
} from './limits';
import type { DelegateOutcome, DelegateReason, DelegateRecord, DelegateState, DelegateStep, DelegateWait, Requester, RunModel, TimeoutScope } from './types';

export interface RecordInit {
  run: string;
  requester: Requester;
  model: RunModel;
  task: string;
  maxSteps?: number;
  offeredTools: string[];
  now: number;
}

export function newRecord(init: RecordInit, mask: RecordMask): DelegateRecord {
  return {
    run: init.run,
    state: 'running',
    requester: init.requester,
    harness: 'Palinurus',
    model: init.model,
    task: mask.text(init.task),
    ...(init.maxSteps != null ? { maxSteps: init.maxSteps } : {}),
    offeredTools: [...init.offeredTools],
    toolsChanges: [],
    steps: [],
    omittedSteps: 0,
    notes: [],
    tables: [],
    usage: { modelCalls: 0, modelMs: 0, toolMs: 0, promptTokens: 0, outputTokens: 0 },
    startedAt: init.now,
    updatedAt: init.now,
  };
}

const oneLine = (s: string, max: number) => clip(s.replace(/\s+/g, ' ').trim(), max).text;

function maskTable(t: TableData, mask: RecordMask): TableData {
  const cell = (s: string) => clip(mask.text(s), CELL_CHARS).text;
  return {
    ...t,
    ...(t.title != null ? { title: cell(t.title) } : {}),
    columns: t.columns.map(cell),
    rows: t.rows.slice(0, TABLE_ROWS).map((r) => r.map(cell)),
  };
}

/** The steps kept: the first KEPT_HEAD_STEPS and the latest ones; the middle is dropped and counted. */
function keepSteps(r: DelegateRecord): DelegateRecord {
  const over = r.steps.length - KEPT_STEPS;
  if (over <= 0) return r;
  return { ...r, steps: [...r.steps.slice(0, KEPT_HEAD_STEPS), ...r.steps.slice(KEPT_HEAD_STEPS + over)], omittedSteps: r.omittedSteps + over };
}

function onAssistant(r: DelegateRecord, e: Extract<AgentEvent, { type: 'assistant' }>, mask: RecordMask): DelegateRecord {
  const usage = {
    ...r.usage,
    modelCalls: r.usage.modelCalls + 1,
    modelMs: r.usage.modelMs + e.ms,
    promptTokens: r.usage.promptTokens + (e.promptTokens ?? 0),
    outputTokens: r.usage.outputTokens + (e.outputTokens ?? 0),
  };
  const content = e.content.trim();
  if (e.toolCalls.length) {
    // What this reply's calls type is hidden in its note too: whether the field is a password is not known yet.
    const typed = e.toolCalls.flatMap((c) => ((c.name === 'type' || c.name === 'write_file') && typeof c.arguments.text === 'string' ? [c.arguments.text] : []));
    const notes = content ? [...r.notes, clip(mask.textWith(content, typed), NOTE_CHARS).text].slice(-KEPT_NOTES) : r.notes;
    return { ...r, usage, notes };
  }
  // A planned step's closing reply is that step's note (the 'step' event); the reply outside the steps is the answer.
  if (e.step != null) return { ...r, usage };
  return { ...r, usage, answer: clip(mask.text(content), ANSWER_CHARS).text };
}

function onToolStart(r: DelegateRecord, call: ToolCall, mask: RecordMask): DelegateRecord {
  // A typed value may go into a password field: the label never shows it (as the MCP bridge's cards).
  const label = describeCall(call.name, call.name === 'type' ? { ...call.arguments, text: MASK } : call.arguments, mask.text);
  const step: DelegateStep = { n: r.steps.length + r.omittedSteps + 1, tool: call.name, args: mask.args(call.name === 'write_file' ? { path: call.arguments.path } : call.arguments), label: mask.text(label) };
  return keepSteps({ ...r, steps: [...r.steps, step], last: step.label });
}

function onToolEnd(r: DelegateRecord, call: ToolCall, out: ToolOutput, mask: RecordMask): DelegateRecord {
  const i = r.steps.findLastIndex((s) => s.tool === call.name && s.ok === undefined);
  const result = clip(mask.text(out.text), KEPT_RESULT_CHARS);
  const ok = !out.error;
  const steps = i < 0 ? r.steps : r.steps.map((s, j) => (j === i ? { ...s, ok, result: result.text, ms: out.ms ?? 0, ...(out.label ? { label: mask.text(out.label) } : {}), ...(result.cut ? { cut: true } : {}) } : s));
  const label = i < 0 ? call.name : steps[i].label;
  const tables = out.table ? [...r.tables, maskTable(out.table, mask)].slice(-KEPT_TABLES) : r.tables;
  const usage = { ...r.usage, toolMs: r.usage.toolMs + (out.ms ?? 0) };
  return { ...r, steps, tables, usage, last: `${label} → ${oneLine(ok ? result.text : `error: ${result.text}`, 120)}` };
}

/** The record after one event of the run. Events that change nothing kept (thinking, deltas) give the same record. */
export function applyEvent(r: DelegateRecord, e: AgentEvent, mask: RecordMask, now: number): DelegateRecord {
  const next = applyKind(r, e, mask, now);
  return next === r ? r : { ...next, updatedAt: now };
}

function applyKind(r: DelegateRecord, e: AgentEvent, mask: RecordMask, now: number): DelegateRecord {
  switch (e.type) {
    case 'assistant':
      return onAssistant(r, e, mask);
    case 'plan':
      return {
        ...r,
        // The split call counts as one of the run's model calls (§6.1).
        usage: {
          ...r.usage,
          modelCalls: r.usage.modelCalls + 1,
          modelMs: r.usage.modelMs + e.ms,
          promptTokens: r.usage.promptTokens + (e.promptTokens ?? 0),
          outputTokens: r.usage.outputTokens + (e.outputTokens ?? 0),
        },
        ...(e.steps.length ? { plan: e.steps.map((s) => ({ text: mask.text(s), status: 'pending' as const })) } : {}),
      };
    case 'step':
      return r.plan ? { ...r, plan: r.plan.map((p, i) => (i === e.index ? { ...p, status: e.status, ...(e.note ? { note: clip(mask.text(e.note), NOTE_CHARS).text } : {}) } : p)) } : r;
    case 'tool-start':
      return onToolStart(r, e.call, mask);
    case 'tool-end':
      return onToolEnd(r, e.call, e.output, mask);
    case 'tools-changed':
      return { ...r, toolsChanges: [...r.toolsChanges, { at: now, added: [...e.added], removed: [...e.removed] }] };
    default:
      return r;
  }
}

/** The record in another live state (waiting, back to running, stopping); a finished record stays as it is. */
export function withState(r: DelegateRecord, state: Exclude<DelegateState, 'done'>, now: number, wait?: DelegateWait): DelegateRecord {
  if (r.state === 'done') return r;
  const { wait: _old, ...rest } = r;
  return { ...rest, state, updatedAt: now, ...(wait ? { wait, last: wait.message } : {}) };
}

/** The record with `ms` more of waiting for a person counted (none: the same record). */
export function addWaited(r: DelegateRecord, ms: number): DelegateRecord {
  return ms > 0 ? { ...r, waitedMs: (r.waitedMs ?? 0) + ms } : r;
}

/**
 * The run's own verdict (§4.7). Palinurus cannot yet check the model's answer against conditions it
 * can verify, so an answer is "unverified" (or "partial" when a planned step failed): the model's
 * word alone is never "complete". A run that did not reach an answer is "partial" when some call
 * worked and "failed" when none did.
 */
export function outcomeOf(r: DelegateRecord, reason: DelegateReason): DelegateOutcome {
  const someWorked = r.steps.some((s) => s.ok) || r.plan?.some((p) => p.status === 'done');
  if (reason === 'answer') return r.plan?.some((p) => p.status === 'failed') ? 'partial' : 'unverified';
  return someWorked ? 'partial' : 'failed';
}

export interface RunEnd {
  reason: DelegateReason;
  timeoutScope?: TimeoutScope;
  forcedEnd?: boolean;
  error?: string;
}

/** The finished record. */
export function finishRecord(r: DelegateRecord, end: RunEnd, mask: RecordMask, now: number): DelegateRecord {
  const { wait: _wait, ...rest } = r;
  return {
    ...rest,
    state: 'done',
    reason: end.reason,
    outcome: outcomeOf(r, end.reason),
    ...(end.timeoutScope ? { timeoutScope: end.timeoutScope } : {}),
    ...(end.forcedEnd ? { forcedEnd: true } : {}),
    ...(end.error ? { error: clip(mask.text(end.error), ERROR_CHARS).text } : {}),
    updatedAt: now,
    endedAt: now,
  };
}
