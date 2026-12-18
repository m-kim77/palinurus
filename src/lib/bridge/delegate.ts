/**
 * delegate_task and its result and stop, as MCP clients get them (delegate-task §3): the tool
 * definitions, offered only while there is something to offer, and the calls, answered for the
 * calling session's own runs only. A run of another session answers like one that does not exist.
 */
import type { CallResult } from '../../../mcp-bridge/src/protocol';
import type { AutoAllowHook } from '../agent/allow';
import { autoAllow } from '../autoallow/store';
import type { AuditEvent } from '../native/audit-queue';
import { riskyAuditEvent } from './risky-audit';
import type { VaultState } from '../agent/chat-tool-context';
import { DELEGATE_TOOL_NAMES } from '../agent/delegated';
import { maskSecrets } from '../agent/steps';
import type { ToolDef } from '../providers/types';
import { delegateModels, MAX_RESULT_WAIT_MS, MAX_WAITS_PER_SESSION, MAX_STEPS_CAP, PAGE_TEXT_NOTICE, viewRecord, type DelegateDetail, type DelegateManager, type DelegateRecord, type StartError } from '../delegate';
import { t } from '../i18n';
import type { Settings } from '../settings-store';
import { collectMaskSecrets } from '../vault/store';

export { DELEGATE_TOOL_NAMES };

/** Answered beside the action queue and without the run lock: they read or stop a run, never a tab (§4.5). */
export const DIRECT_DELEGATE_TOOLS: ReadonlySet<string> = new Set(['get_delegate_result', 'stop_delegate']);

/**
 * Calls answered beside the session's action queue and the workspace lock: a delegated run's result
 * and stop, and list_tabs (workspaces §5.3), so a stuck action never holds them up.
 */
export const isDirectCall = (name: string): boolean => DIRECT_DELEGATE_TOOLS.has(name) || name === 'list_tabs';

/** What the offered delegation tools depend on. */
export interface DelegateOffer {
  /** The labels of the connections chosen for delegated work. */
  models: readonly string[];
  /** Some run is kept (running or finished, of any session): its result and stop stay offered. */
  kept: boolean;
}

/** The labels MCP clients pick from. */
export const delegateLabels = (s: Settings): string[] => delegateModels(s).map((m) => m.label);

const DETAILS: readonly DelegateDetail[] = ['answer', 'summary', 'full'];
const DEFAULT_WAIT_SECONDS = 60;
const MAX_WAIT_SECONDS = MAX_RESULT_WAIT_MS / 1000;
const MAX_TASK_CHARS = 20_000;

/**
 * The delegation tools to offer: none with no chosen connection and no kept run; with no chosen
 * connection but runs kept, only their result and stop (a new delegation is closed, §3).
 */
export function delegateToolDefs(offer: DelegateOffer): ToolDef[] {
  const defs: ToolDef[] = [];
  if (offer.models.length) {
    defs.push({
      name: 'delegate_task',
      description:
        'Hand one browser task to a model connection the user chose in Palinurus. The model works in the Palinurus side panel with the same tools, site limit and approvals as the panel chat, in its own tab (one of your tabs if you name it, else a new one), and you get a run id at once with the tools it was offered. Read the result with get_delegate_result. Write the completion conditions into the task; the outcome is the run\'s own verdict, check it against your goal yourself.',
      parameters: {
        type: 'object',
        properties: {
          model: { type: 'string', enum: [...offer.models], description: 'The model connection, by the name Palinurus shows.' },
          task: { type: 'string', description: 'The task, as the user would write it in the panel chat, with its completion conditions.' },
          request_folders: { type: 'boolean', description: 'Only when the task needs project files. Ask the user to choose folders and access for this run before starting. Default false, no files.' },
          max_steps: { type: 'integer', description: `Tool steps at most, 1 to ${MAX_STEPS_CAP}; default: the panel chat's step limit.` },
          tab: { type: 'string', description: 'One of your tabs (T1, T2…) to start in; it is lent to the run until it ends. Omitted: a new tab.' },
        },
        required: ['model', 'task'],
      },
    });
  }
  if (offer.models.length || offer.kept) {
    defs.push(
      {
        name: 'get_delegate_result',
        description: `The state or result of a run you started with delegate_task. Waits up to wait_seconds for it to end or to wait for the user, then answers with where it is. ${PAGE_TEXT_NOTICE}`,
        parameters: {
          type: 'object',
          properties: {
            run: { type: 'string', description: 'The run id delegate_task gave.' },
            wait_seconds: { type: 'integer', description: `0 to ${MAX_WAIT_SECONDS}, default ${DEFAULT_WAIT_SECONDS}; 0 answers at once.` },
            detail: { type: 'string', enum: [...DETAILS], description: 'answer: state, outcome and answer only; summary (default): with the steps, results cut short; full: with longer results.' },
          },
          required: ['run'],
        },
      },
      {
        name: 'stop_delegate',
        description: 'Stop a run you started with delegate_task. Actions already done are not undone. Answers "stopping" until it has ended, then its final state; read its record with get_delegate_result.',
        parameters: {
          type: 'object',
          properties: { run: { type: 'string', description: 'The run id delegate_task gave.' } },
          required: ['run'],
        },
      },
    );
  }
  return defs;
}

export interface DelegateCall {
  name: string;
  args: Record<string, unknown>;
}

export interface DelegateCallDeps {
  chooseFolders?: (model: string, task: string) => Promise<import('../delegate').DelegateScope | undefined>;
  manager: Pick<DelegateManager, 'start' | 'waitFor' | 'stop' | 'cancelStart'>;
  /** The settings the call was checked against. */
  settings: Settings;
  /** The run's owner: the calling session's lane. */
  owner: string;
  /** The calling client as the user sees it ("Claude Code"). */
  client: string;
  /** The parent's vault state, read at the start and again before each model call. */
  vault: () => Promise<VaultState>;
  /** Values the calling session must not get back (its own masked secrets), read live. */
  secrets?: () => Iterable<string>;
  /** The MCP call's signal: ends a result wait only (the run goes on); a start cancelled meanwhile is stopped again. */
  signal?: AbortSignal;
  /** Risky-click questions are forced now for this caller (confirmRiskyInForce), read before every action of its runs. */
  forceConfirm?: () => boolean;
  /** The requester's workspace is locked for saved info: its runs start and stay locked. */
  savedInfoLocked?: () => boolean;
  /** Who presses and where each risky press of its runs is recorded (the helper audit). */
  autoAllowHook?: AutoAllowHook;
}

/**
 * The answer as JSON, every string in it masked first, as a tool result is (tools.ts): the caller's
 * own secrets, the panel's global ones and the vault's values as they are now, in all the forms
 * collectMaskSecrets knows (escaped, encoded, cut). Masked before serialising, so JSON escaping
 * cannot hide a value from it.
 */
async function json(v: unknown, deps: DelegateCallDeps): Promise<string> {
  const vault = await deps.vault().catch((): VaultState => ({ vault: undefined, vaultLocked: true }));
  let own: string[] = [];
  try {
    own = [...(deps.secrets?.() ?? [])];
  } catch {
    own = [];
  }
  const variants = collectMaskSecrets({ activeSecrets: own, vault: vault.vault });
  const deep = (x: unknown): unknown => {
    if (typeof x === 'string') return maskSecrets(x, variants);
    if (Array.isArray(x)) return x.map(deep);
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, deep(y)]));
    return x;
  };
  return JSON.stringify(variants.length ? deep(v) : v, null, 2);
}

/**
 * The auto-allow and audit hook of a session's delegated runs: the user's own rules apply as to the
 * session's calls, and each risky press ends in one helper audit event naming the session's client.
 */
export function delegateAutoAllow(client: string, audit: (event: AuditEvent) => void): AutoAllowHook {
  const by = `${client} (delegate_task)`;
  return { by, check: (action) => autoAllow.check(action), record: (outcome) => audit(riskyAuditEvent(outcome, by)) };
}

const CANCELLED: CallResult = { text: 'Cancelled.', error: true };

const WAIT_LIMITED = {
  run: 'Answered at once: another get_delegate_result call is already waiting for this run. Wait for that one.',
  session: `Answered at once: this session already has ${MAX_WAITS_PER_SESSION} get_delegate_result calls waiting. Wait for those, or call again with wait_seconds 0.`,
} as const;

const refuse = (error: StartError | 'bad_arguments' | 'unknown_run', message: string): CallResult => ({ text: JSON.stringify({ error, message }, null, 2), error: true });

/** The same answer for a run that does not exist and for one of another session (§4.4). */
const unknownRun = (run: string) => refuse('unknown_run', `No delegated run "${run}" belongs to this session.`);

const runId = (args: Record<string, unknown>): string | undefined => (typeof args.run === 'string' && args.run.trim() ? args.run.trim() : undefined);

/** A whole number from what the client sent (JSON numbers, or a digit string some clients send); undefined when absent, NaN when not one. */
function whole(v: unknown): number | undefined {
  if (v == null || v === '') return undefined;
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v) : NaN;
  return Number.isInteger(n) ? n : NaN;
}

/** State, and outcome and reason once done: what stop answers. */
const stopView = (r: DelegateRecord) => ({ run: r.run, state: r.state, ...(r.state === 'done' && r.outcome ? { outcome: r.outcome } : {}), ...(r.state === 'done' && r.reason ? { reason: r.reason } : {}) });

async function start(args: Record<string, unknown>, deps: DelegateCallDeps): Promise<CallResult> {
  const models = delegateModels(deps.settings);
  const asked = typeof args.model === 'string' ? args.model.trim() : undefined;
  const model = models.find((m) => m.label === asked);
  if (!model) return refuse('unknown_model', `Pick model from: ${models.map((m) => JSON.stringify(m.label)).join(', ') || '(none: no model connection is chosen for delegated work in Palinurus)'}.`);
  const task = typeof args.task === 'string' ? args.task.trim() : '';
  if (!task) return refuse('bad_arguments', 'task is empty: write the task and its completion conditions.');
  if (task.length > MAX_TASK_CHARS) return refuse('bad_arguments', `task is longer than ${MAX_TASK_CHARS} characters.`);
  const maxSteps = whole(args.max_steps);
  if (Number.isNaN(maxSteps) || (maxSteps != null && maxSteps < 1)) return refuse('bad_arguments', `max_steps must be a whole number from 1 to ${MAX_STEPS_CAP}.`);
  if (args.tab != null && (typeof args.tab !== 'string' || !/^\s*t?\s*\d+\s*$/i.test(args.tab))) return refuse('bad_arguments', 'tab must be one of your tabs, like "T1".');
  const tab = typeof args.tab === 'string' ? `T${/\d+/.exec(args.tab)![0]}` : undefined;
  if (deps.signal?.aborted) return CANCELLED;
  const scope = args.request_folders === true ? await deps.chooseFolders?.(model.label, task) : undefined;
  if (deps.signal?.aborted) return CANCELLED;
  if (args.request_folders === true && !scope) return refuse('scope_denied', 'No project folders available or access declined. Do not retry without the user.');
  const started = await deps.manager.start({
    ...(scope ? { scope } : {}),
    requester: { session: deps.owner, client: deps.client },
    connection: model.provider.id,
    task,
    ...(maxSteps != null ? { maxSteps } : {}),
    ...(tab ? { tab } : {}),
    vault: deps.vault,
    ...(deps.secrets ? { parentSecrets: deps.secrets } : {}),
    ...(deps.forceConfirm ? { forceConfirm: deps.forceConfirm } : {}),
    ...(deps.savedInfoLocked ? { savedInfoLocked: deps.savedInfoLocked } : {}),
    ...(deps.autoAllowHook ? { autoAllowHook: deps.autoAllowHook } : {}),
  });
  if (!started.ok) return refuse(started.error, started.message);
  const r = started.record;
  // Nobody is there to get the run id: the run must not go on, nor wait to be read.
  if (deps.signal?.aborted) {
    deps.manager.cancelStart(deps.owner, r.run);
    return CANCELLED;
  }
  return { text: await json({ run: r.run, state: r.state, model: r.model.label, offered_tools: r.offeredTools }, deps) };
}

async function result(args: Record<string, unknown>, deps: DelegateCallDeps): Promise<CallResult> {
  const run = runId(args);
  if (!run) return refuse('bad_arguments', 'run is missing: pass the id delegate_task gave.');
  const seconds = whole(args.wait_seconds);
  if (Number.isNaN(seconds)) return refuse('bad_arguments', `wait_seconds must be a whole number from 0 to ${MAX_WAIT_SECONDS}.`);
  const detail = args.detail == null ? 'summary' : DETAILS.find((d) => d === args.detail);
  if (!detail) return refuse('bad_arguments', `detail must be one of ${DETAILS.join(', ')}.`);
  const timeoutMs = Math.min(MAX_WAIT_SECONDS, Math.max(0, seconds ?? DEFAULT_WAIT_SECONDS)) * 1000;
  const got = await deps.manager.waitFor(deps.owner, run, { timeoutMs, ...(deps.signal ? { signal: deps.signal } : {}) });
  if (!got) return unknownRun(run);
  const view = viewRecord(got.record, detail);
  return { text: await json(got.limited ? { ...view, not_waited: WAIT_LIMITED[got.limited] } : view, deps) };
}

async function stop(args: Record<string, unknown>, deps: DelegateCallDeps): Promise<CallResult> {
  const run = runId(args);
  if (!run) return refuse('bad_arguments', 'run is missing: pass the id delegate_task gave.');
  const record = await deps.manager.stop(deps.owner, run);
  if (!record) return unknownRun(run);
  return { text: await json(stopView(record), deps) };
}

/** The bridge log's label: the model and the run, never the task (it may hold anything the client wrote). */
export function describeDelegateCall(call: DelegateCall): string {
  const run = String(runId(call.args) ?? '?').slice(0, 20);
  if (call.name === 'delegate_task') return t(`작업 위임 → ${String(call.args.model ?? '?').slice(0, 80)}`, `Delegate → ${String(call.args.model ?? '?').slice(0, 80)}`);
  if (call.name === 'stop_delegate') return t(`위임 중지 ${run}`, `Stop delegated run ${run}`);
  return t(`위임 결과 ${run}`, `Delegated run result ${run}`);
}

/** Runs one delegation call for the session `deps.owner`. */
export async function runDelegateCall(call: DelegateCall, deps: DelegateCallDeps): Promise<CallResult> {
  if (call.name === 'delegate_task') return start(call.args, deps);
  if (call.name === 'get_delegate_result') return result(call.args, deps);
  if (call.name === 'stop_delegate') return stop(call.args, deps);
  return { text: `"${call.name}" is not a delegation tool.`, error: true };
}
