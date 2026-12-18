/**
 * The panel's delegate list and detail as plain data (§7). Pure: it reads records and diagnoses and
 * returns what the UI draws.
 *
 * Panel only: the whole view (rows, steps, results, evidence, local notes) is for the user's own screen. It
 * never goes to a report, a GitHub link or an MCP reply; those are built from their own closed inputs
 * (`report.ts`, `view.ts`).
 *
 * Privacy inside the panel: the model's own words about why it was stuck (`neededText`, `note`, `unofferedTools`) and the
 * names it gave to tools it was not offered are model output. They appear ONLY in `DetailView.localOnly`,
 * which the UI shows as plain text (never HTML or Markdown) and never passes to MCP, a report or a link.
 * Every other field is a fixed value, Palinurus's own data, or a masked record field.
 */
import { categoryLabel, diagRunOf, shouldDiagnose, type BlockedBy, type BlockedKind, type Diagnosis, type Evidence, type LocalOnlyNotes, type NeededCategory } from './diagnose';
import { UNOFFERED_TOOL, offeredSet } from './sanitize';
import { stepsDone } from './view';
import type { DelegateOutcome, DelegateReason, DelegateRecord, DelegateState, DelegateWait, PlanLine, TimeoutScope } from './types';
import type { TableData } from '../agent/table';

/** Where a row sits in the list: working, waiting for a person, or finished. */
/** Shown in place of the result of a call of a tool that was not offered (the real text names the tool). */
export const UNOFFERED_RESULT = '(no such tool)';

export type RowGroup = 'running' | 'waiting' | 'done';

export interface ListRow {
  run: string;
  group: RowGroup;
  state: DelegateState;
  /** "Codex" */
  requester: string;
  /** "LM Studio · gemma-3-27b" */
  model: string;
  /** "Codex → LM Studio · gemma-3-27b · 7 steps" is built by the UI from these. */
  stepsDone: number;
  maxSteps?: number;
  /** The latest progress line. */
  last?: string;
  /** What the run waits for. */
  wait?: Pick<DelegateWait, 'kind' | 'reason' | 'message' | 'deadline'>;
  /** Finished runs: how it ended. */
  outcome?: DelegateOutcome;
  reason?: DelegateReason;
  startedAt: number;
  endedAt?: number;
  /** The stop button works (not already stopping or done). */
  canStop: boolean;
  /** The run was cut off after being told to stop. */
  forcedEnd?: boolean;
  /** Stuck: the kind, so the row can show the mark. */
  blockedKind?: BlockedKind;
}

export interface ListView {
  running: ListRow[];
  waiting: ListRow[];
  done: ListRow[];
}

export interface DetailStep {
  n: number;
  /** An offered tool's name, or "(unoffered tool)". */
  tool: string;
  label: string;
  ok?: boolean;
  result?: string;
  ms?: number;
  cut?: boolean;
}

/** `hidden`: nothing to report; `diagnosing`: stuck, the one question is not answered yet; `ready`: the button works. */
export type ReportButton = 'hidden' | 'diagnosing' | 'ready';

export interface BlockedView {
  kind: BlockedKind;
  needed: NeededCategory | null;
  /** "save file", for people to read. */
  neededLabel: string | null;
  where: number | null;
  evidence: readonly Evidence[];
}

export interface DetailView {
  run: string;
  state: DelegateState;
  requester: string;
  model: string;
  /** The instruction as the record keeps it (masked). */
  task: string;
  stepsDone: number;
  maxSteps?: number;
  steps: DetailStep[];
  omittedSteps: number;
  plan?: PlanLine[];
  notes: string[];
  tables: TableData[];
  answer?: string;
  error?: string;
  outcome?: DelegateOutcome;
  reason?: DelegateReason;
  timeoutScope?: TimeoutScope;
  forcedEnd?: boolean;
  wait?: Pick<DelegateWait, 'kind' | 'reason' | 'message' | 'deadline'>;
  canStop: boolean;
  blockedBy?: BlockedView;
  reportButton: ReportButton;
  /** The model's own words. Plain text only; see the file's note. Absent when there is no diagnosis. */
  localOnly?: LocalOnlyNotes;
}

/** Diagnoses by run id, as the panel keeps them. */
export type DiagnosisOf = (run: string) => Diagnosis | undefined;

const waitOf = (r: DelegateRecord): ListRow['wait'] => (r.wait ? { kind: r.wait.kind, reason: r.wait.reason, message: r.wait.message, deadline: r.wait.deadline } : undefined);

const canStop = (r: DelegateRecord): boolean => r.state !== 'done' && r.state !== 'stopping';

export function groupOf(state: DelegateState): RowGroup {
  if (state === 'done') return 'done';
  return state === 'waiting_approval' || state === 'waiting_user' ? 'waiting' : 'running';
}

/**
 * The progress line. It may hold the model's name for a tool that was not offered: that name is replaced
 * wherever it stands, so a waiting message written after such a call keeps its own text.
 */
function lastLine(r: DelegateRecord): string | undefined {
  if (!r.last) return undefined;
  const offered = offeredSet(diagRunOf(r).offeredTools);
  const names = [...new Set(r.steps.filter((s) => !offered.has(s.tool) && s.tool).map((s) => s.tool))];
  return names.reduce((line, name) => line.split(name).join(UNOFFERED_TOOL), r.last);
}

export function listRow(r: DelegateRecord, diagnosis?: Diagnosis): ListRow {
  const wait = waitOf(r);
  const last = lastLine(r);
  return {
    run: r.run,
    group: groupOf(r.state),
    state: r.state,
    requester: r.requester.client,
    model: r.model.label,
    stepsDone: stepsDone(r),
    ...(r.maxSteps != null ? { maxSteps: r.maxSteps } : {}),
    ...(last ? { last } : {}),
    ...(wait ? { wait } : {}),
    ...(r.state === 'done' && r.outcome ? { outcome: r.outcome } : {}),
    ...(r.state === 'done' && r.reason ? { reason: r.reason } : {}),
    startedAt: r.startedAt,
    ...(r.endedAt != null ? { endedAt: r.endedAt } : {}),
    canStop: canStop(r),
    ...(r.forcedEnd ? { forcedEnd: true } : {}),
    ...(diagnosis ? { blockedKind: diagnosis.blockedBy.kind } : {}),
  };
}

/** Running and waiting rows newest first; finished rows by when they ended, newest first. */
export function listView(records: readonly DelegateRecord[], diagnosisOf: DiagnosisOf = () => undefined): ListView {
  const out: ListView = { running: [], waiting: [], done: [] };
  const byStart = (a: ListRow, b: ListRow) => b.startedAt - a.startedAt;
  for (const r of records) out[groupOf(r.state)].push(listRow(r, diagnosisOf(r.run)));
  out.running.sort(byStart);
  out.waiting.sort(byStart);
  out.done.sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt));
  return out;
}

function blockedView(b: BlockedBy): BlockedView {
  return { kind: b.kind, needed: b.needed, neededLabel: b.needed ? categoryLabel(b.needed) : null, where: b.where, evidence: b.evidence };
}

/**
 * `diagnosisOn` is the setting (§10: the stuck question is on by default and can be turned off). With it off no
 * question is asked, so there is nothing to wait for: the button is hidden unless a diagnosis already exists.
 */
export function reportButtonOf(r: DelegateRecord, diagnosis?: Diagnosis, diagnosisOn = true): ReportButton {
  if (r.state !== 'done') return 'hidden';
  if (diagnosis) return 'ready';
  if (!diagnosisOn) return 'hidden';
  return shouldDiagnose(diagRunOf(r)) ? 'diagnosing' : 'hidden';
}

export function detailView(r: DelegateRecord, diagnosis?: Diagnosis, diagnosisOn = true): DetailView {
  const offered = offeredSet(diagRunOf(r).offeredTools);
  const wait = waitOf(r);
  return {
    run: r.run,
    state: r.state,
    requester: r.requester.client,
    model: r.model.label,
    task: r.task,
    stepsDone: stepsDone(r),
    ...(r.maxSteps != null ? { maxSteps: r.maxSteps } : {}),
    // A call of a tool that was not offered carries the model's own name for it, in the tool and in the label: both are replaced.
    steps: r.steps.map((s) => {
      const known = offered.has(s.tool);
      return {
        n: s.n,
        tool: known ? s.tool : UNOFFERED_TOOL,
        label: known ? s.label : UNOFFERED_TOOL,
        ...(s.ok !== undefined ? { ok: s.ok } : {}),
        // The text of a refused call is `Unknown tool "<name>"`: the model's name, so it is replaced as well.
        ...(s.result != null ? { result: known ? s.result : UNOFFERED_RESULT } : {}),
        ...(s.ms != null ? { ms: s.ms } : {}),
        ...(s.cut ? { cut: true } : {}),
      };
    }),
    omittedSteps: r.omittedSteps,
    ...(r.plan ? { plan: r.plan } : {}),
    notes: r.notes,
    tables: r.tables,
    ...(r.answer != null ? { answer: r.answer } : {}),
    ...(r.error ? { error: r.error } : {}),
    ...(r.outcome ? { outcome: r.outcome } : {}),
    ...(r.reason ? { reason: r.reason } : {}),
    ...(r.timeoutScope ? { timeoutScope: r.timeoutScope } : {}),
    ...(r.forcedEnd ? { forcedEnd: true } : {}),
    ...(wait ? { wait } : {}),
    canStop: canStop(r),
    ...(diagnosis ? { blockedBy: blockedView(diagnosis.blockedBy) } : {}),
    reportButton: reportButtonOf(r, diagnosis, diagnosisOn),
    ...(diagnosis ? { localOnly: diagnosis.local } : {}),
  };
}
