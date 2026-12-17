/**
 * The stuck report of a direct chat run (delegate-task §4.8, the same one a delegated run has).
 * After a run that did not finish the chat asks the same model once, with no tools, what got in
 * the way, and puts the record's own evidence beside the answer. The report is built by report.ts
 * from closed values only: never the user's request, the model's reply or what a page said. The
 * extension sends nothing: the user opens the prefilled link themselves.
 */
import { DIAGNOSE_LIMIT_MS } from './delegate/limits';
import { diagnose, shouldDiagnose, type AskReply, type DiagRun, type DiagStep, type Diagnosis } from './delegate/diagnose';
import { buildReport, type Report } from './delegate/report';
import type { DelegateReason } from './delegate/types';
import type { LLMClient } from './providers/types';
import type { RunRecord } from './usage/store';

/** What a chat run did, kept as it goes (a new trace per change: nothing is edited in place). */
export interface RunTrace {
  /** The tools offered to the model, also those added later in the run. */
  offered: readonly string[];
  steps: readonly DiagStep[];
  /** A planned step of a long request failed. */
  planFailed: boolean;
}

export const startTrace = (offered: readonly string[]): RunTrace => ({ offered: [...new Set(offered)], steps: [], planFailed: false });

/** The tools the user's settings added mid-run count as offered from then on. */
export const traceOffered = (trace: RunTrace, added: readonly string[]): RunTrace => ({ ...trace, offered: [...new Set([...trace.offered, ...added])] });

/** A tool call began. `args` are the call's arguments with typed values already hidden. Its step number is the returned `n`. */
export function traceCall(trace: RunTrace, tool: string, args: Record<string, unknown>): { trace: RunTrace; n: number } {
  const n = trace.steps.length + 1;
  return { trace: { ...trace, steps: [...trace.steps, { n, tool, args }] }, n };
}

/** The call numbered `n` ended. `error` is its error text (masked) when it failed. */
export function traceResult(trace: RunTrace, n: number, ok: boolean, error?: string): RunTrace {
  return { ...trace, steps: trace.steps.map((s) => (s.n === n ? { ...s, ok, ...(!ok && error ? { error } : {}) } : s)) };
}

export const tracePlanFailed = (trace: RunTrace): RunTrace => (trace.planFailed ? trace : { ...trace, planFailed: true });

/** How the run ended, as the chat reports it. */
export type ChatEndReason = Extract<DelegateReason, 'answer' | 'max-steps' | 'repeating' | 'aborted' | 'error' | 'declined'>;

export const diagRunOfTrace = (trace: RunTrace, reason: ChatEndReason): DiagRun => ({
  reason,
  offeredTools: [...trace.offered],
  steps: [...trace.steps],
  ...(trace.planFailed ? { planFailed: true } : {}),
});

/**
 * Whether the finished chat run is asked about: the `diagnoseStuck` setting is on (only `false` turns it off) and the
 * run is one shouldDiagnose names (max steps, repeating, an error, or an answer that follows a failed call or a failed
 * plan step; never a stop or a decline by the user).
 */
export function wantsChatDiagnosis(diagnoseStuck: boolean | undefined, run: DiagRun): boolean {
  return diagnoseStuck !== false && shouldDiagnose(run);
}

export interface ChatDiagnosisInput {
  run: DiagRun;
  client: Pick<LLMClient, 'chat'>;
  /** Stops the question (a new request, a new chat, a closed view). */
  signal: AbortSignal;
  /** The extension's version. */
  version: string;
  connection: { kind: string; local: boolean; model: string };
  /** Values the report must never show: the request and the model's answer. */
  scrub: readonly string[];
  /** How long the question may take; the default is the delegated runs'. */
  limitMs?: number;
  /** Masks the run's secrets (typed passwords and the turn's secrets; tool output is already vault-masked) out of the question and the notes. */
  mask?: (s: string) => string;
  /** Told what the one question cost, also when its answer is dropped (a stopped or replaced question that was already answered). */
  onUsage?: (usage: DiagnosisUsage) => void;
}

/** What the diagnosis question cost: part of the chat run's own usage (delegate-task §4.8, §6.1), never a record of its own. */
export type DiagnosisUsage = Diagnosis['usage'];

/** The run's usage record with the diagnosis question's calls, tokens and time added (same id and source: it stays one record of the chat). */
export function withDiagnosisUsage(run: RunRecord, d: DiagnosisUsage): RunRecord {
  return {
    ...run,
    llmCalls: run.llmCalls + d.modelCalls,
    promptTokens: run.promptTokens + d.promptTokens,
    outputTokens: run.outputTokens + d.outputTokens,
    totalMs: run.totalMs + d.modelMs,
  };
}

/**
 * Asks once and returns the report to show. Null: the run was not one to ask about, or the question was
 * stopped. A model that cannot answer still gives a report (kind unknown) with the record's evidence.
 */
export async function diagnoseChatRun(input: ChatDiagnosisInput): Promise<Report | null> {
  const ctrl = new AbortController();
  const stop = () => ctrl.abort();
  input.signal.addEventListener('abort', stop);
  const timer = setTimeout(stop, input.limitMs ?? DIAGNOSE_LIMIT_MS);
  try {
    const diagnosis = await diagnose(input.run, async (question): Promise<AskReply> => {
      const started = Date.now();
      const res = await input.client.chat([{ role: 'user', content: question }], [], ctrl.signal);
      return { text: res.content, usage: { ms: Date.now() - started, promptTokens: res.promptTokens, outputTokens: res.outputTokens } };
    }, input.mask ? { mask: input.mask } : {});
    if (diagnosis && diagnosis.usage.modelCalls > 0) input.onUsage?.(diagnosis.usage);
    if (!diagnosis || input.signal.aborted) return null;
    return buildReport({ version: input.version, connection: input.connection, run: input.run, blockedBy: diagnosis.blockedBy, scrub: input.scrub.filter((v) => v.length > 0) });
  } finally {
    clearTimeout(timer);
    input.signal.removeEventListener('abort', stop);
  }
}
