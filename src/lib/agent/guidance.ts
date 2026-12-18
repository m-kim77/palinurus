/**
 * Instructions sent while a direct chat run is going (session-screen §4.1, workspaces §6 "진행 확인과 지시 변경").
 * One RunGuidance belongs to one run. The run takes an instruction up after its current action finishes and
 * before its next tool executes. An instruction either adds to the work (the rest of the plan stays) or changes
 * the rest of it (the rest of the plan and the approvals given or asked for so far are void; what was already
 * done is not undone). It is delivered once, to this run only: when the run ends, or the plan has changed since
 * the user wrote it, it is dropped, never sent to a new run.
 */

export type GuidanceMode = 'add' | 'change';
/** pending: not taken up yet; applied: the run took it up; discarded: it was not delivered. */
export type GuidanceState = 'pending' | 'applied' | 'discarded';

export interface GuidanceEntry {
  id: string;
  mode: GuidanceMode;
  text: string;
  state: GuidanceState;
}

export type SubmitResult = { ok: true; id: string } | { ok: false; reason: 'empty' | 'ended' | 'stale' };

/** What a run takes up at once: `change` when the rest of the plan was replaced; `texts` are the instructions that count, in order. */
export interface Applied {
  change: boolean;
  texts: string[];
}

export interface GuidanceHooks {
  /** An entry was added or its state changed (a new object each time). */
  onEntry?: (entry: GuidanceEntry) => void;
  /** Called as the run takes instructions up, before it continues: the place to void what a change voids (earlier approvals). */
  onApply?: (applied: Applied) => void;
}

export class RunGuidance {
  private entries: GuidanceEntry[] = [];
  private planVersion = 0;
  private closed = false;
  private voided = false;
  private revision: Applied | undefined;
  private seq = 0;

  constructor(
    /** The run this belongs to. */
    readonly runId: string,
    private readonly hooks: GuidanceHooks = {},
  ) {}

  /** How many times the plan was changed by an instruction. An instruction written against an older one is stale. */
  get version(): number {
    return this.planVersion;
  }

  /**
   * Queues an instruction. `expectVersion` is the plan version the user saw when writing it: a different one
   * means the plan changed since, and the instruction is refused (so it is not applied to a plan it was not written for).
   */
  submit(mode: GuidanceMode, text: string, expectVersion: number = this.planVersion): SubmitResult {
    const clean = text.trim();
    if (!clean) return { ok: false, reason: 'empty' };
    if (this.closed) return { ok: false, reason: 'ended' };
    if (expectVersion !== this.planVersion) return { ok: false, reason: 'stale' };
    const entry: GuidanceEntry = { id: `${this.runId}:${++this.seq}`, mode, text: clean, state: 'pending' };
    this.entries = [...this.entries, entry];
    this.hooks.onEntry?.(entry);
    return { ok: true, id: entry.id };
  }

  hasPending(): boolean {
    return this.entries.some((e) => e.state === 'pending');
  }

  /** A change is waiting: the rest of the plan is as good as gone already. */
  hasPendingChange(): boolean {
    return this.entries.some((e) => e.state === 'pending' && e.mode === 'change');
  }

  private setState(id: string, state: GuidanceState): void {
    this.entries = this.entries.map((e) => (e.id === id ? { ...e, state } : e));
    const entry = this.entries.find((e) => e.id === id);
    if (entry) this.hooks.onEntry?.(entry);
  }

  /**
   * The run takes everything pending up. A change makes the instructions queued before it moot (it replaces
   * the work they were about): those are dropped, the change and what came after it count.
   */
  take(): Applied | null {
    const pending = this.entries.filter((e) => e.state === 'pending');
    if (!pending.length) return null;
    const lastChange = pending.findLastIndex((e) => e.mode === 'change');
    for (const e of pending.slice(0, Math.max(0, lastChange))) this.setState(e.id, 'discarded');
    const counted = pending.slice(Math.max(0, lastChange));
    const applied: Applied = { change: lastChange >= 0, texts: counted.map((e) => e.text) };
    if (applied.change) this.planVersion += 1;
    this.voided = false;
    this.hooks.onApply?.(applied);
    for (const e of counted) this.setState(e.id, 'applied');
    return applied;
  }

  /** An approval that was asked is withdrawn because a change came in: the answer that follows is not the user's "no". */
  markVoided(): void {
    this.voided = true;
  }

  /** Whether a decline just now was this withdrawal (and clears it). */
  consumeVoided(): boolean {
    const was = this.voided;
    this.voided = false;
    return was;
  }

  /** A planned run: the change is handed to the plan runner, which drops the plan and starts over from the changed request. */
  setRevision(applied: Applied): void {
    this.revision = applied;
  }

  takeRevision(): Applied | undefined {
    const r = this.revision;
    this.revision = undefined;
    return r;
  }

  /** The run is over: whatever was not taken up is dropped. */
  end(): void {
    this.closed = true;
    for (const e of this.entries.filter((x) => x.state === 'pending')) this.setState(e.id, 'discarded');
  }
}

/** The line the model reads when the run takes instructions up (the user's own words follow it). */
export function guidanceMessage(applied: Applied): string {
  const [first, ...rest] = applied.texts;
  const extra = rest.length ? `\nThen also:\n${rest.map((x) => `- ${x}`).join('\n')}` : '';
  return applied.change
    ? `[The user CHANGED the task while you were working. Drop what was left of your earlier plan; what you already did stays done and is not undone. Any approval the user gave before does not count any more: actions that need approval are asked about again. Do this now, instead of the rest of the earlier plan. Read the page again before acting, it may have changed.]\n${first}${extra}`
    : `[The user sent an instruction while you were working. Keep the rest of your plan and also do this. Read the page again before your next action, it may have changed.]\n${first}${extra}`;
}

/** The request a planned run starts over with after a change: the changed instruction (and the ones after it). */
export function revisedRequest(applied: Applied): string {
  return applied.texts.join('\n');
}

export const SKIPPED_FOR_GUIDANCE = 'Not run: the user sent a new instruction before this action. Reconsider with it in mind; the page may have changed.';
export const VOIDED_APPROVAL = 'Not done: the question to the user about this action was withdrawn because the user changed the task. Nothing was pressed or sent by this call. The earlier plan is void.';
