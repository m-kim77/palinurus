/**
 * The run manager (§4.5 – §4.7): starts delegated runs within the concurrency limits, keeps their
 * records, answers waits and stops, ends runs whose session is gone, and lets only the requester's
 * session read or stop a run: to anyone else a run answers like one that does not exist (§4.4).
 */
import type { AutoAllowHook } from '../agent/allow';
import type { VaultState } from '../agent/chat-tool-context';
import type { IdentityHint } from '../identity/profile';
import type { LLMClient, ProviderConfig } from '../providers/types';
import { isLocalUrl } from '../providers/util';
import type { Settings } from '../settings-store';
import { capacityBusy, CAPACITY, type CapacityLimits, type Slot } from './capacity';
import { realTimers, type TimerHandle, type Timers } from './clock';
import { buildRunContext, RunSecrets, type DelegateTabs } from './context';
import { blockedByView, diagnose, diagRunOf, shouldDiagnose, type Diagnosis } from './diagnose';
import { recordMask } from './mask';
import { BRIDGE_GRACE_MS, DIAGNOSE_LIMIT_MS, MAX_RESULT_WAIT_MS, MAX_STEPS_CAP, MAX_WAITS_PER_RUN, MAX_WAITS_PER_SESSION, RUN_LIMIT_MS, STOP_GRACE_MS, WAIT_LIMIT_MS } from './limits';
import { delegateModels } from './models';
import { endClient } from '../read/store';
import { recordBytes, RETENTION, toEvict, unviewedFull, type KeptRun, type RetentionLimits } from './retention';
import { DelegateRun } from './run';
import { recordDelegateUsage } from './usage';
import { beyondParent, grantedFolders, toolFolders, type DelegateScope } from './scope';
import type { DelegateArtifact, DelegateRecord, Requester, WaitEvent } from './types';
import type { DelegateUser } from './waits';

export interface ManagerLimits {
  capacity: CapacityLimits;
  retention: RetentionLimits;
  runMs: number;
  waitMs: number;
  graceMs: number;
  /** How long a run told to stop has to end before it is cut off. */
  stopGraceMs: number;
  /** How long the stuck-diagnosis question may take. */
  diagnoseMs: number;
}

export const MANAGER_LIMITS: ManagerLimits = { capacity: CAPACITY, retention: RETENTION, runMs: RUN_LIMIT_MS, waitMs: WAIT_LIMIT_MS, graceMs: BRIDGE_GRACE_MS, stopGraceMs: STOP_GRACE_MS, diagnoseMs: DIAGNOSE_LIMIT_MS };

export interface DelegateDeps {
  /** The saved settings as they are now. */
  settings: () => Promise<Settings>;
  tabs: DelegateTabs;
  user: DelegateUser;
  /** A client for a connection (createClient). */
  client: (p: ProviderConfig) => LLMClient;
  /** The connection with the model its server has loaded now (syncServedModel); default: as saved. */
  served?: (p: ProviderConfig) => Promise<ProviderConfig>;
  /** Labels and sites of the identity profiles, as the chat reads them (loadIdentityHints). */
  identity?: () => Promise<IdentityHint[]>;
  timers?: Timers;
  limits?: Partial<ManagerLimits>;
  /** A record changed (the panel follows runs through it). */
  onChange?: (r: DelegateRecord) => void;
  /** Writes the run's usage record (§6.1); default: the usage store. Called after each model step, then at the end, and again with the diagnosis. */
  usage?: (r: DelegateRecord, diagnosis?: Diagnosis) => Promise<void>;
  onWait?: (e: WaitEvent) => void;
  /**
   * The run ended and its tabs are back; its captures are still there. Returns the captures the user chose to
   * share with the requester, already copied into its @captures/ (delegate-task §5). Not called when the requester is gone.
   */
  handOver?: (run: { run: string; requester: Requester; client: string }) => DelegateArtifact[];
}

export interface StartRequest {
  requester: Requester;
  /** The connection's id in Settings; it must be one chosen for delegated work. */
  connection: string;
  task: string;
  maxSteps?: number;
  /** One of the requester's tabs ("T1"); none: a new tab. */
  tab?: string;
  /** The folders the user gave the delegation; none: no local folders. */
  scope?: DelegateScope;
  /** The parent's vault state, read at the start and before each model call (§4.3). */
  vault: () => Promise<VaultState>;
  /** The requesting session's own secrets, read live: hidden from the run's model and record from the start. */
  parentSecrets?: () => Iterable<string>;
  /** Risky-click questions are forced now whatever the setting says (workspaces §8); read before every action. */
  forceConfirm?: () => boolean;
  /** The requester's workspace is locked for saved info (workspaces §3.3); read before every call of the run. */
  savedInfoLocked?: () => boolean;
  /** Who presses and where each risky press of the run is recorded (the helper audit). */
  autoAllowHook?: AutoAllowHook;
}

export type StartError = 'unknown_model' | 'capacity_busy' | 'unread_full' | 'scope_denied' | 'session_ended' | 'start_failed';

export type StartResult = { ok: true; record: DelegateRecord } | { ok: false; error: StartError; message: string };

export interface WaitOptions {
  /** How long to wait at most; clamped to 0–300 s. Default 60 s. */
  timeoutMs?: number;
  /** Ends this wait only; the run goes on. */
  signal?: AbortSignal;
}

/** A wait's answer: the record, and why it did not wait when too many waits were open already. */
export interface WaitResult {
  record: DelegateRecord;
  /** run: another wait for this run is open; session: the session has MAX_WAITS_PER_SESSION open. */
  limited?: 'run' | 'session';
}

interface Entry {
  run: DelegateRun;
  session: string;
  connection: string;
  record: DelegateRecord;
  /** The run ended and its tabs are back; only then is its finished record stored and shown. */
  finished: boolean;
  /** The run's end is being handled: its tabs are released exactly once. */
  finalized: boolean;
  viewedAt?: number;
  bytes: number;
  /** Its session is gone (or its start was cancelled): dropped once it ends. */
  orphan?: boolean;
  waiters: Set<() => void>;
  /** Its start was cancelled: it holds no place among the runs while it stops. */
  cancelled?: boolean;
  /** Settles once the finished record is stored (set when the run's end is being handled). */
  final?: Promise<void>;
  /** The model's client, for the one stuck-diagnosis question. */
  client: LLMClient;
  /** The run's secrets (its own, the vault's and the parent's), to hide in the stuck question and its answer. */
  secrets: RunSecrets;
  /** Model calls already written to the usage store: a record is written again only when it grew. */
  usageCalls: number;
  /** The stuck question is being asked. */
  diagnosing?: boolean;
  /** The stuck-diagnosis, panel only (it holds the model's own words): never read by a requester's call. */
  diagnosis?: Diagnosis;
  /** Ends the stuck question (the session ended). */
  diagnosisEnd?: () => void;
}

const NO_SCOPE: DelegateScope = { folders: [], parent: async () => [] };
const DEFAULT_WAIT_MS = 60_000;

const fail = (error: StartError, message: string): StartResult => ({ ok: false, error, message });

/** What a start was doing when it failed, for the message: never the exception's own text, which may name a host or a key. */
type Stage = 'tabs' | 'model' | 'vault' | 'setup';

const CAUSES: Record<Stage, string> = {
  tabs: 'no tab could be lent to it',
  model: 'the model connection could not be reached',
  vault: 'the saved-login state could not be read',
  setup: 'it could not be set up',
};

const startFailed = (stage: Stage): StartResult => fail('start_failed', `The run could not be started: ${CAUSES[stage]}.`);

/** The start found its session gone after waiting. */
class SessionEnded extends Error {}

/** A wait in ms: the default for a missing or non-finite value, then within 0 to the 300 s cap. */
export function waitMs(asked: number | undefined): number {
  const ms = typeof asked === 'number' && Number.isFinite(asked) ? asked : DEFAULT_WAIT_MS;
  return Math.min(MAX_RESULT_WAIT_MS, Math.max(0, ms));
}

/** A record a wait answers with at once: finished, or waiting for a person. */
const settled = (e: Entry) => e.finished || e.record.state === 'waiting_approval' || e.record.state === 'waiting_user';

export class DelegateManager {
  private readonly entries = new Map<string, Entry>();
  private readonly reserved = new Map<string, string>();
  private readonly grace = new Map<string, TimerHandle>();
  /** Bumped when a session ends: a start that began before it must not leave a run behind. */
  private readonly generations = new Map<string, number>();
  /** One object per requesting session, shared by its runs: counts kept per conversation (resend_request's cap) cannot be reset by delegating again. */
  private readonly conversations = new Map<string, object>();
  private readonly limits: ManagerLimits;
  private readonly timers: Timers;
  private seq = 0;

  constructor(private readonly deps: DelegateDeps) {
    this.limits = { ...MANAGER_LIMITS, ...deps.limits };
    this.timers = deps.timers ?? realTimers;
  }

  /**
   * Starts a run. Refused without side effects when the connection is not one chosen for delegated
   * work, the session has too many unread results, the scope asks for more than the parent has, or
   * the runs are at their limit. A start that fails later gives back its place and its tabs.
   */
  async start(req: StartRequest): Promise<StartResult> {
    const session = req.requester.session;
    const generation = this.generationOf(session);
    const settings = await this.deps.settings().catch(() => undefined);
    if (!settings) return fail('start_failed', 'The settings could not be read.');
    const model = delegateModels(settings).find((m) => m.provider.id === req.connection);
    if (!model) return fail('unknown_model', 'That model connection is not available for delegated work. Choose one from the list.');
    if (unviewedFull(this.kept(), session, this.limits.retention)) return fail('unread_full', 'Too many finished delegated runs are unread. Read their results first.');
    const scope = req.scope ?? NO_SCOPE;
    const parent = await scope.parent().catch(() => []);
    if (beyondParent(scope.folders, parent).length) return fail('scope_denied', 'The folders asked for go beyond what the requesting session may use.');
    // From the check to the reservation nothing waits: two starts cannot both take the last place.
    const busy = capacityBusy(this.slots(), model.provider.id, this.limits.capacity);
    if (busy) return fail('capacity_busy', busy === 'total' ? 'As many delegated runs as allowed are running. Try again later.' : 'That model connection is busy with another delegated run. Try again later.');
    const id = `d${++this.seq}`;
    this.reserved.set(id, model.provider.id);
    let run: DelegateRun | undefined;
    let stage: Stage = 'tabs';
    try {
      const lease = await this.deps.tabs.lease(id, { session, model: model.label, ...(req.tab ? { tab: req.tab } : {}) });
      stage = 'model';
      const provider = this.deps.served ? await this.deps.served(model.provider) : model.provider;
      stage = 'vault';
      const vault = await req.vault();
      // Identity profiles live in the vault: read only when the parent's vault is open.
      const identity = vault.vault ? await this.deps.identity?.().catch(() => undefined) : undefined;
      stage = 'setup';
      // The last wait is over: from here to the stored run nothing waits.
      if (this.generationOf(session) !== generation) throw new SessionEnded();
      const secrets = new RunSecrets(req.parentSecrets);
      const maxSteps = clampSteps(req.maxSteps);
      const client = this.deps.client(provider);
      run = new DelegateRun({
        init: {
          run: id,
          requester: req.requester,
          model: { connection: provider.id, label: model.label, kind: provider.kind, model: provider.model, local: isLocalUrl(provider.baseUrl) },
          task: req.task,
          ...(maxSteps != null ? { maxSteps } : {}),
        },
        provider,
        settings,
        client,
        maxSteps: maxSteps ?? settings.stepLimit,
        user: this.deps.user,
        timers: this.timers,
        limits: { runMs: this.limits.runMs, waitMs: this.limits.waitMs, stopGraceMs: this.limits.stopGraceMs },
        secrets,
        hooks: { changed: (r) => this.changed(id, r), wait: (e) => this.tell(() => this.deps.onWait?.(e)) },
      });
      const readFolders = async () => toolFolders(grantedFolders(scope.folders, await scope.parent()));
      const context = buildRunContext({
        provider,
        settings,
        readSettings: this.deps.settings,
        vault,
        readVault: req.vault,
        folders: toolFolders(grantedFolders(scope.folders, parent)),
        readFolders,
        lease,
        identity,
        waits: run.waits,
        secrets,
        signal: run.signal,
        clientId: clientOf(id),
        conversation: this.conversationOf(session),
        ...(req.forceConfirm ? { forceConfirm: req.forceConfirm } : {}),
        ...(req.savedInfoLocked ? { savedInfoLocked: req.savedInfoLocked } : {}),
        ...(req.autoAllowHook ? { autoAllowHook: req.autoAllowHook } : {}),
      });
      const record = run.begin(context.offeredTools);
      this.entries.set(id, { run, session, connection: provider.id, record, finished: false, finalized: false, bytes: 0, waiters: new Set(), client, secrets, usageCalls: 0 });
      this.reserved.delete(id);
      const started = run;
      void run.run(context).then(
        (r) => this.finalize(id, r),
        () => this.finalize(id, started.settle({ reason: 'error', error: 'The run failed unexpectedly.' })),
      );
      return { ok: true, record };
    } catch (e) {
      run?.discard();
      this.reserved.delete(id);
      endClient(clientOf(id));
      await this.release(id);
      return e instanceof SessionEnded ? fail('session_ended', 'The requesting session ended before the run could start.') : startFailed(stage);
    }
  }

  /** The run's record for its own session; undefined for an unknown run or another session's. */
  get(session: string, run: string): DelegateRecord | undefined {
    const e = this.owned(session, run);
    return e ? this.read(e) : undefined;
  }

  /**
   * The record once the run ends or waits for a person, or as it is when the time is up or the
   * wait is cancelled. Cancelling ends only this wait, never the run.
   */
  async wait(session: string, run: string, opts: WaitOptions = {}): Promise<DelegateRecord | undefined> {
    return (await this.waitFor(session, run, opts))?.record;
  }

  /**
   * As wait(), telling when it answered at once because too many waits were open: one per run and
   * MAX_WAITS_PER_SESSION per session. A run whose end is being handled is answered once it is stored.
   */
  async waitFor(session: string, run: string, opts: WaitOptions = {}): Promise<WaitResult | undefined> {
    const e = this.owned(session, run);
    if (!e) return undefined;
    await this.wrapUp(e);
    const ms = waitMs(opts.timeoutMs);
    if (settled(e) || ms === 0 || opts.signal?.aborted) return { record: this.read(e) };
    const limited = e.waiters.size >= MAX_WAITS_PER_RUN ? 'run' : this.openWaits(session) >= MAX_WAITS_PER_SESSION ? 'session' : undefined;
    if (limited) return { record: this.read(e), limited };
    return new Promise((resolve) => {
      const finish = () => {
        this.timers.clear(timer);
        opts.signal?.removeEventListener('abort', finish);
        e.waiters.delete(check);
        resolve({ record: this.read(e) });
      };
      const check = () => {
        if (settled(e)) finish();
      };
      const timer = this.timers.set(finish, ms);
      opts.signal?.addEventListener('abort', finish);
      e.waiters.add(check);
    });
  }

  /**
   * Stops the run: "stopping" until it has ended, then its final record. Stopping again gives the
   * current one; a run already wrapping up answers with its final record once it is stored.
   */
  async stop(session: string, run: string): Promise<DelegateRecord | undefined> {
    const e = this.owned(session, run);
    if (!e) return undefined;
    if (!e.finalized) e.run.end({ reason: 'aborted' });
    await this.wrapUp(e);
    return this.read(e);
  }

  /**
   * The start's caller went away before it got the run (the MCP call was cancelled): the run stops,
   * and is dropped once it has ended, so it is never counted as a result left unread.
   */
  cancelStart(session: string, run: string): void {
    const e = this.owned(session, run);
    if (!e) return;
    e.orphan = true;
    e.cancelled = true;
    if (e.finished) this.drop(run);
    else e.run.end({ reason: 'aborted' });
  }

  /** The panel's own stop: the user may stop any run. */
  stopByUser(run: string): DelegateRecord | undefined {
    const e = this.entries.get(run);
    if (!e) return undefined;
    e.run.end({ reason: 'aborted' });
    return e.record;
  }

  /** Every kept record, for the panel. */
  records(): DelegateRecord[] {
    return [...this.entries.values()].map((e) => e.record);
  }

  /**
   * The stuck-diagnosis of a run, for the panel only: it holds the model's own words, so it is never
   * handed to a requester (the MCP replies are built from the record alone).
   */
  diagnosisOf(run: string): Diagnosis | undefined {
    return this.entries.get(run)?.diagnosis;
  }

  /** The stuck question of a finished run is still being asked. */
  isDiagnosing(run: string): boolean {
    return this.entries.get(run)?.diagnosing === true;
  }

  /** The session has runs kept (running or finished). */
  hasRuns(session: string): boolean {
    return [...this.entries.values()].some((e) => e.session === session);
  }

  /** The bridge dropped the session: its runs go on, and stop if it is not back within the grace time (§4.6). */
  bridgeDropped(session: string): void {
    if (this.grace.has(session)) return;
    this.grace.set(
      session,
      this.timers.set(() => this.endSession(session), this.limits.graceMs),
    );
  }

  /** The same session came back (verified by the bridge) in time: its runs and records stay. */
  bridgeReturned(session: string): void {
    const t = this.grace.get(session);
    if (t !== undefined) this.timers.clear(t);
    this.grace.delete(session);
  }

  /** The session ended: its runs stop and its records go. */
  endSession(session: string): void {
    this.bridgeReturned(session);
    this.generations.set(session, this.generationOf(session) + 1);
    this.conversations.delete(session);
    for (const [id, e] of this.entries) {
      if (e.session !== session) continue;
      if (e.finished) {
        e.diagnosisEnd?.();
        this.entries.delete(id);
        continue;
      }
      e.orphan = true;
      e.diagnosisEnd?.();
      endClient(clientOf(id));
      e.run.end({ reason: 'aborted' });
    }
  }

  /** Waits while the run's end is being handled (its tabs going back), so what is read is its final record. */
  private async wrapUp(e: Entry): Promise<void> {
    if (e.finalized && !e.finished) await e.final;
  }

  private openWaits(session: string): number {
    let n = 0;
    for (const e of this.entries.values()) if (e.session === session) n += e.waiters.size;
    return n;
  }

  private owned(session: string, run: string): Entry | undefined {
    const e = this.entries.get(run);
    return e && e.session === session ? e : undefined;
  }

  /** The record as handed to its session; a finished one counts as read from now on. */
  private read(e: Entry): DelegateRecord {
    if (e.finished && e.viewedAt == null) {
      e.viewedAt = this.timers.now();
      for (const id of toEvict(this.kept(), e.session, this.limits.retention)) this.drop(id);
    }
    return e.diagnosis ? { ...e.record, blockedBy: blockedByView(e.diagnosis.blockedBy) } : e.record;
  }

  /** A kept record goes: a stuck question still going for it ends with it. */
  private drop(id: string): void {
    this.entries.get(id)?.diagnosisEnd?.();
    this.entries.delete(id);
  }

  /** A run's record changed. A finished record waits for finalize: it is shown only once the tabs are back. */
  private changed(id: string, r: DelegateRecord): void {
    if (r.state === 'done') return;
    const e = this.entries.get(id);
    if (e) {
      if (e.finalized) return;
      e.record = r;
      // One write per model step (and for the split call): not for every event.
      if (r.usage.modelCalls > e.usageCalls) {
        e.usageCalls = r.usage.modelCalls;
        this.writeUsage(r);
      }
      for (const w of [...e.waiters]) w();
    }
    this.tell(() => this.deps.onChange?.(r));
  }

  /** The run ended (or was cut off): its tabs go back first, then its finished record is stored and told. Once per run. */
  private async finalize(id: string, record: DelegateRecord): Promise<void> {
    const e = this.entries.get(id);
    if (!e || e.finalized) return;
    e.finalized = true;
    let stored = (): void => undefined;
    e.final = new Promise((resolve) => (stored = resolve));
    try {
      await this.release(id);
    } finally {
      this.store(id, e, record);
      stored();
    }
  }

  private handOver(id: string, record: DelegateRecord): DelegateArtifact[] {
    try {
      return this.deps.handOver?.({ run: id, requester: record.requester, client: clientOf(id) }) ?? [];
    } catch {
      return [];
    }
  }

  private store(id: string, e: Entry, ended: DelegateRecord): void {
    // What the user chose to share goes to the requester first: the run's own captures are gone with it.
    const artifacts = e.orphan ? [] : this.handOver(id, ended);
    // Its captures and what it read are its own: gone with it.
    endClient(clientOf(id));
    const record = artifacts.length ? { ...ended, artifacts } : ended;
    e.record = record;
    e.bytes = recordBytes(record);
    e.finished = true;
    this.writeUsage(record);
    if (e.orphan) this.entries.delete(id);
    else if (shouldDiagnose(diagRunOf(record))) e.diagnosing = true;
    this.tell(() => this.deps.onChange?.(record));
    for (const w of [...e.waiters]) w();
    if (e.diagnosing) void this.askWhyStuck(e, record);
  }

  /** Writes the run's usage; a storage failure never breaks a run. */
  private writeUsage(r: DelegateRecord, diagnosis?: Diagnosis): void {
    const write = this.deps.usage ?? recordDelegateUsage;
    void Promise.resolve()
      .then(() => write(r, diagnosis))
      .catch(() => undefined);
  }

  /**
   * The one stuck question (§4.8), unless the setting turned it off. Its cost goes into the run's usage
   * record, and the answer is kept with the run for the panel's report button.
   */
  private async askWhyStuck(e: Entry, record: DelegateRecord): Promise<void> {
    const ctrl = new AbortController();
    const timer = this.timers.set(() => ctrl.abort(), this.limits.diagnoseMs);
    e.diagnosisEnd = () => ctrl.abort();
    try {
      const on = (await this.deps.settings().catch(() => undefined))?.diagnoseStuck !== false;
      if (!on || ctrl.signal.aborted) return;
      const mask = recordMask(() => e.secrets.values()).text;
      const diagnosis = await diagnose(
        diagRunOf(record),
        async (question) => {
          const started = this.timers.now();
          const res = await e.client.chat([{ role: 'user', content: question }], [], ctrl.signal);
          return { text: res.content, usage: { ms: this.timers.now() - started, promptTokens: res.promptTokens, outputTokens: res.outputTokens } };
        },
        { mask },
      );
      // The entry was evicted or its session ended meanwhile: a late answer writes nothing.
      if (!diagnosis || this.entries.get(record.run) !== e) return;
      e.diagnosis = diagnosis;
      this.writeUsage(record, diagnosis);
    } finally {
      this.timers.clear(timer);
      e.diagnosing = false;
      e.diagnosisEnd = undefined;
      if (this.entries.get(record.run) === e) this.tell(() => this.deps.onChange?.(record));
    }
  }

  private async release(id: string): Promise<void> {
    try {
      await this.deps.tabs.release(id);
    } catch {
      // Nothing more can be done for tabs that will not come back; the run ends all the same.
    }
  }

  /** A listener of the panel must never break a run, a wait or a finalization. */
  private tell(notify: () => void): void {
    try {
      notify();
    } catch {
      // ignored
    }
  }

  private conversationOf(session: string): object {
    const known = this.conversations.get(session);
    if (known) return known;
    const fresh = {};
    this.conversations.set(session, fresh);
    return fresh;
  }

  private generationOf(session: string): number {
    return this.generations.get(session) ?? 0;
  }

  private slots(): Slot[] {
    const live = [...this.entries.entries()].filter(([, e]) => !e.finished && !e.cancelled).map(([run, e]) => ({ run, connection: e.connection }));
    return [...live, ...[...this.reserved].map(([run, connection]) => ({ run, connection }))];
  }

  private kept(): KeptRun[] {
    return [...this.entries.entries()].map(([run, e]) => ({ run, session: e.session, done: e.finished, ...(e.viewedAt != null ? { viewedAt: e.viewedAt } : {}), bytes: e.bytes }));
  }
}

/** max_steps within 1–MAX_STEPS_CAP; undefined (not given: the chat's limit applies) for a missing or non-finite value. */
export function clampSteps(n: number | undefined): number | undefined {
  return typeof n === 'number' && Number.isFinite(n) ? Math.min(MAX_STEPS_CAP, Math.max(1, Math.round(n))) : undefined;
}

/** The read store's and @captures/'s key for one run. */
const clientOf = (run: string): string => `delegate:${run}`;
