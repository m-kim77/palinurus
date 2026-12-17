/**
 * One delegated run: the chat's runTask on the run's own context, its clock and waits, and its
 * record built from the run's events. The run manager starts it and reads its record.
 */
import type { AgentEvent } from '../agent/agent';
import { runTask } from '../agent/split';
import { outputSecrets } from '../agent/tool-output';
import type { LLMClient, ProviderConfig } from '../providers/types';
import type { Settings } from '../settings-store';
import { RunClock, type TimerHandle, type Timers } from './clock';
import type { RunContext, RunSecrets } from './context';
import { recordMask, type RecordMask } from './mask';
import { applyEvent, finishRecord, newRecord, withState, type RecordInit, type RunEnd } from './record';
import type { DelegateRecord, DelegateWait, WaitEvent } from './types';
import { runWaits, type DelegateUser, type RunWaits } from './waits';

export interface RunLimits {
  runMs: number;
  waitMs: number;
  /** How long a run told to stop has to end before it is cut off. */
  stopGraceMs: number;
}

export interface RunHooks {
  /** The record changed (a finished record is not announced here: the manager does that once the tabs are back). */
  changed(r: DelegateRecord): void;
  wait(e: WaitEvent): void;
}

export interface RunSetup {
  init: Omit<RecordInit, 'offeredTools' | 'now'>;
  provider: ProviderConfig;
  settings: Settings;
  client: LLMClient;
  maxSteps?: number;
  user: DelegateUser;
  timers: Timers;
  limits: RunLimits;
  secrets: RunSecrets;
  hooks: RunHooks;
}

type Done = Extract<AgentEvent, { type: 'done' }>;

export class DelegateRun {
  readonly id: string;
  readonly waits: RunWaits;
  private readonly ctrl = new AbortController();
  private readonly clock: RunClock;
  private readonly mask: RecordMask;
  private record: DelegateRecord | undefined;
  private ending: RunEnd | undefined;
  private done: Done | undefined;
  /** The run has its final record (it ended, or was cut off): what a late event or result says is ignored. */
  private settled = false;
  private cutOffTimer: TimerHandle | undefined;
  private readonly cutOff: Promise<DelegateRecord>;
  private giveUp: (r: DelegateRecord) => void = () => undefined;

  constructor(private readonly setup: RunSetup) {
    this.id = setup.init.run;
    this.cutOff = new Promise((resolve) => (this.giveUp = resolve));
    this.mask = recordMask(() => setup.secrets.values());
    this.clock = new RunClock(setup.limits.runMs, () => this.end({ reason: 'timeout', timeoutScope: 'execution' }), setup.timers);
    this.waits = runWaits(
      {
        run: this.id,
        signal: this.ctrl.signal,
        clock: this.clock,
        timers: setup.timers,
        limitMs: setup.limits.waitMs,
        mask: (s) => this.mask.text(s),
        changed: (type, wait) => this.onWait(type, wait),
        end: (reason, scope) => this.end({ reason, ...(scope ? { timeoutScope: scope } : {}) }),
      },
      setup.user,
    );
  }

  get signal(): AbortSignal {
    return this.ctrl.signal;
  }

  /** The record so far; set once the run has begun. */
  current(): DelegateRecord | undefined {
    return this.record;
  }

  /** Makes the run's first record, before it runs. */
  begin(offeredTools: string[]): DelegateRecord {
    const record = newRecord({ ...this.setup.init, offeredTools, now: this.setup.timers.now() }, this.mask);
    this.record = record;
    this.setup.hooks.changed(record);
    return record;
  }

  /**
   * Runs the task to its end and gives the finished record. Never rejects, and gives the record
   * cut off at the stop grace when the run does not end after it was told to. Called once, after begin().
   */
  run(context: RunContext): Promise<DelegateRecord> {
    return Promise.race([this.execute(context), this.cutOff]);
  }

  /** Stops the run; the first reason given is the one kept (a timeout stays a timeout). It is cut off if it does not end in time. */
  end(why: RunEnd): void {
    if (this.settled) return;
    this.ending ??= why;
    if (this.record) this.update(withState(this.record, 'stopping', this.setup.timers.now()));
    this.ctrl.abort();
    this.cutOffTimer ??= this.setup.timers.set(() => this.cutOffNow(), this.setup.limits.stopGraceMs);
  }

  /** Gives up a run that never began (its start failed): its clock and waits end. */
  discard(): void {
    this.settled = true;
    this.stopTimers();
    this.ctrl.abort();
    this.setup.secrets.clear();
  }

  /** The finished record now, whatever the run is doing; the first call decides, later ones give the same record. */
  settle(end: RunEnd): DelegateRecord {
    if (this.record?.state === 'done') return this.record;
    this.settled = true;
    this.stopTimers();
    this.ctrl.abort();
    const base = this.record ?? this.begin([]);
    const finished = this.finished(base, end);
    this.record = finished;
    this.setup.secrets.clear();
    this.giveUp(finished);
    return finished;
  }

  private async execute(context: RunContext): Promise<DelegateRecord> {
    const { setup } = this;
    try {
      const page = await context.ctx.browser.tab().catch(() => undefined);
      await runTask({
        text: setup.init.task,
        turn: context.turn,
        split: setup.settings.splitTasks !== false,
        stream: setup.settings.stream !== false,
        page: { url: page?.url, title: page?.title },
        client: setup.client,
        contextLimit: setup.provider.numCtx || (setup.provider.kind === 'ollama' ? 16384 : undefined),
        ctx: context.ctx,
        history: [],
        maxSteps: setup.maxSteps,
        // Only the user's help pauses a delegated run: the calls left in that reply are not run, and the page is read again.
        waitIfPaused: async () => this.waits.takeResume(),
        refresh: context.refresh,
        signal: this.ctrl.signal,
        onEvent: (e) => this.onEvent(e),
      });
    } catch (e) {
      this.done ??= { type: 'done', reason: this.ctrl.signal.aborted ? 'aborted' : 'error', error: e instanceof Error ? e.message : 'The run failed.' };
    }
    return this.settle(this.endOf());
  }

  private endOf(): RunEnd {
    const done = this.done ?? { type: 'done', reason: 'error', error: 'The run ended without a result.' };
    return this.ending ?? { reason: done.reason, ...(done.error ? { error: done.error } : {}) };
  }

  private cutOffNow(): void {
    const why = this.ending?.reason ?? 'aborted';
    const seconds = Math.round(this.setup.limits.stopGraceMs / 1000);
    this.settle({
      reason: 'not-stopped',
      ...(this.ending?.timeoutScope ? { timeoutScope: this.ending.timeoutScope } : {}),
      error: `The run did not stop within ${seconds} s after it was told to (${why}) and was cut off.`,
    });
  }

  private finished(base: DelegateRecord, end: RunEnd): DelegateRecord {
    const now = this.setup.timers.now();
    try {
      return finishRecord(base, end, this.mask, now);
    } catch {
      // Masking the error text failed: the record ends without it rather than not at all.
      const { error: _unmasked, ...rest } = end;
      return finishRecord(base, rest, this.mask, now);
    }
  }

  private stopTimers(): void {
    this.clock.stop();
    if (this.cutOffTimer !== undefined) this.setup.timers.clear(this.cutOffTimer);
    this.cutOffTimer = undefined;
  }

  private onEvent(e: AgentEvent): void {
    if (this.settled) return;
    if (e.type === 'done') {
      this.done = e;
      return;
    }
    if (e.type === 'tool-end') for (const v of outputSecrets(e.output)) this.setup.secrets.active.add(v);
    if (this.record) this.update(applyEvent(this.record, e, this.mask, this.setup.timers.now()));
  }

  private onWait(type: WaitEvent['type'], wait: DelegateWait): void {
    if (this.settled) return;
    const now = this.setup.timers.now();
    if (this.record && this.record.state !== 'stopping') {
      const next = type === 'start' ? withState(this.record, wait.kind === 'approval' ? 'waiting_approval' : 'waiting_user', now, wait) : withState(this.record, 'running', now);
      this.update(next);
    }
    this.setup.hooks.wait({ type, run: this.id, wait });
  }

  private update(r: DelegateRecord): void {
    if (r === this.record || this.settled) return;
    this.record = r;
    this.setup.hooks.changed(r);
  }
}
