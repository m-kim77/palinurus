/**
 * Works through the list: one item at a time, each in a fresh conversation, the ledger row
 * written here by code. How an item is worked on (a tab, a model) is passed in.
 */
import { t } from '../i18n';
import { judgeItem, type FailCause, type Judgement, type WorkOutcome } from './judge';
import { addNote } from './parse';
import type { AutopilotItem, AutopilotLimits, AutopilotRun, ResultColumn, RiskyMode } from './types';

export interface NewRunInput {
  id: string;
  now: number;
  model: string;
  goal: string;
  doneWhen: string;
  plan: string;
  items: string[];
  columns: ResultColumn[];
  limits: AutopilotLimits;
  risky: RiskyMode;
  allowedActions: string[];
  sites: string[];
}

export function newRun(input: NewRunInput): AutopilotRun {
  const { now, items, ...rest } = input;
  return {
    ...rest,
    createdAt: now,
    updatedAt: now,
    items: items.map((text, id) => ({ id, text, status: 'waiting', values: {}, attempts: 0 })),
    notes: [],
    state: 'paused',
  };
}

/** What the model gets for one try at an item. */
export interface WorkInput {
  item: AutopilotItem;
  run: AutopilotRun;
  /** Tips from earlier items. */
  notes: string[];
  /** The last try at this item, when it failed. */
  previous?: { reason: string; next: string };
  signal: AbortSignal;
}

export interface RunAutopilotOptions {
  run: AutopilotRun;
  work: (input: WorkInput) => Promise<WorkOutcome>;
  signal: AbortSignal;
  /** Called after every change; awaited, so the ledger on disk is never behind by more than one step. */
  save: (run: AutopilotRun) => Promise<void>;
  onUpdate: (run: AutopilotRun) => void;
  now?: () => number;
}

export interface Progress {
  /** Items no longer waiting or running. */
  finished: number;
  total: number;
  done: number;
  failed: number;
  needsCheck: number;
  skipped: number;
}

export function progressOf(run: Pick<AutopilotRun, 'items'>): Progress {
  const count = (status: AutopilotItem['status']) => run.items.filter((i) => i.status === status).length;
  const done = count('done');
  const failed = count('failed');
  const needsCheck = count('needs-check');
  const skipped = count('skipped');
  return { finished: done + failed + needsCheck + skipped, total: run.items.length, done, failed, needsCheck, skipped };
}

const withItem = (run: AutopilotRun, item: AutopilotItem): AutopilotRun => ({ ...run, items: run.items.map((i) => (i.id === item.id ? item : i)) });

/** A run as it must be read back after the panel or the browser closed: nothing is running any more. */
export function settleAfterClose(run: AutopilotRun): AutopilotRun {
  const items = run.items.map((i) => (i.status === 'running' ? { ...i, status: 'waiting' as const } : i));
  return { ...run, items, state: run.state === 'running' ? 'paused' : run.state };
}

const requeue = (i: AutopilotItem): AutopilotItem => ({ id: i.id, text: i.text, status: 'waiting', values: {}, attempts: 0 });

/** The failed items put back in the queue. */
export function retryFailed(run: AutopilotRun): AutopilotRun {
  return { ...run, state: 'paused', pauseReason: undefined, items: run.items.map((i) => (i.status === 'failed' ? requeue(i) : i)) };
}

/** The chosen items put back in the queue, whatever their state. */
export function retrySelected(run: AutopilotRun, ids: readonly number[]): AutopilotRun {
  return { ...run, state: 'paused', pauseReason: undefined, items: run.items.map((i) => (ids.includes(i.id) ? requeue(i) : i)) };
}

interface Failure {
  reason: string;
  cause?: FailCause;
}

const LOGIN = /로그인|log.?in|sign.?in|세션|session|unauthori[sz]ed|\b401\b|\b403\b/i;

/** One line on what a run of failures has in common. */
export function commonCause(failures: readonly Failure[]): string {
  const most = (pick: (f: Failure) => boolean) => failures.filter(pick).length * 2 > failures.length;
  if (most((f) => f.cause === 'model-error')) return t('모델 서버에 연결하지 못하고 있습니다.', 'The model server cannot be reached.');
  if (most((f) => f.cause === 'site-limit')) return t('사이트 제한에 걸리고 있습니다. 허용할 사이트를 확인하세요.', 'The site limit keeps stopping the run. Check the allowed sites.');
  if (most((f) => LOGIN.test(f.reason))) return t('로그인이 풀린 것 같습니다.', 'The login seems to have expired.');
  if (most((f) => f.cause === 'evidence' && /→ 5\d\d/.test(f.reason))) return t('사이트가 서버 오류를 내고 있습니다.', 'The site keeps answering with server errors.');
  if (most((f) => f.cause === 'limit')) return t('항목마다 단계 한도 안에 끝내지 못하고 있습니다.', 'Items keep running out of steps.');
  const last = failures[failures.length - 1]?.reason ?? '';
  return t(`같은 실패가 이어지고 있습니다: ${last}`, `The same failure keeps happening: ${last}`);
}

/** Tries that end without anyone to ask again or anything to gain from asking. */
const noRetry = (j: Judgement) => j.status !== 'failed' || j.cause === 'declined';

interface ItemEnd {
  judgement: Judgement;
  attempts: number;
  note?: string;
  /** Why the item was left unfinished and the run must stop: the user stopped it, or the tab is gone. */
  halted?: 'aborted' | 'tab-gone';
  /** Of the last try. */
  logged?: boolean;
  requestsId?: string;
}

async function workItem(run: AutopilotRun, item: AutopilotItem, opts: RunAutopilotOptions): Promise<ItemEnd> {
  let judgement: Judgement | undefined;
  let note: string | undefined;
  let attempts = 0;
  let logged: boolean | undefined;
  let requestsId: string | undefined;
  while (attempts < run.limits.attempts) {
    const previous = judgement ? { reason: judgement.reason, next: judgement.next } : undefined;
    let outcome: WorkOutcome;
    try {
      outcome = await opts.work({ item, run, notes: run.notes, previous, signal: opts.signal });
    } catch (e) {
      outcome = { endReason: 'error', error: e instanceof Error ? e.message : String(e), serious: [] };
    }
    if (opts.signal.aborted || outcome.endReason === 'aborted') return { judgement: judgement ?? withoutVerdict(), attempts, halted: 'aborted' };
    // Nothing of the list can be done without the tab: no point in failing item after item.
    if (outcome.endReason === 'tab-gone') return { judgement: judgement ?? withoutVerdict(), attempts, halted: 'tab-gone' };
    attempts += 1;
    judgement = judgeItem(outcome, run.columns);
    // Only an item that held up passes a tip on: a page that derailed one item must not steer the next.
    note = judgement.status === 'done' ? outcome.finish?.note || undefined : undefined;
    logged = outcome.logged;
    requestsId = outcome.requestsId;
    if (noRetry(judgement)) break;
  }
  return { judgement: judgement ?? withoutVerdict(), attempts, note, logged, requestsId };
}

const withoutVerdict = (): Judgement => ({ status: 'failed', values: {}, reason: '', next: '' });

/** A run of skips this many times the failure limit pauses the run: the goal or the list is probably off. */
const SKIP_STREAK_FACTOR = 3;

class SaveError extends Error {}

export async function runAutopilot(opts: RunAutopilotOptions): Promise<AutopilotRun> {
  const now = opts.now ?? Date.now;
  const startedAt = now();
  // An item left "running" by a run that broke off is picked up again.
  let run: AutopilotRun = { ...settleAfterClose(opts.run), state: 'running', pauseReason: undefined };
  let streak: Failure[] = [];
  let skips = 0;
  const show = (next: AutopilotRun) => {
    run = { ...next, updatedAt: now() };
    opts.onUpdate(run);
  };
  const commit = async (next: AutopilotRun) => {
    const stamped = { ...next, updatedAt: now() };
    try {
      await opts.save(stamped);
    } catch (e) {
      throw new SaveError(e instanceof Error ? e.message : String(e));
    }
    run = stamped;
    opts.onUpdate(run);
  };
  const pause = async (reason?: string) => {
    await commit({ ...settleAfterClose(run), state: 'paused', pauseReason: reason });
    return run;
  };

  const loop = async (): Promise<AutopilotRun> => {
    for (;;) {
      const item = run.items.find((i) => i.status === 'waiting');
      if (!item) break;
      if (opts.signal.aborted) return pause();
      if (run.limits.minutes > 0 && now() - startedAt >= run.limits.minutes * 60_000) {
        return pause(t(`전체 시간 한도(${run.limits.minutes}분)에 닿아 멈췄습니다.`, `Paused at the total time limit (${run.limits.minutes} min).`));
      }
      // Shown, not stored: on disk an item in hand is still waiting, which is what a reopened panel must find.
      show(withItem(run, { ...item, status: 'running' }));
      const t0 = now();
      const end = await workItem(run, item, opts);
      if (end.halted === 'aborted') return pause();
      if (end.halted === 'tab-gone') return pause(t('대상 탭이 닫혔거나 조작할 수 없게 됐습니다. 탭을 다시 열고 이어서 하세요.', 'The target tab was closed or can no longer be controlled. Open it again and continue.'));
      const j = end.judgement;
      // The ledger row is written here, from the judgement: the model never sees or edits the table.
      const row: AutopilotItem = { ...item, status: j.status, values: j.values, reason: j.reason || undefined, next: j.next || undefined, attempts: end.attempts, ms: now() - t0, endedAt: now(), logged: end.logged || undefined, requestsId: end.requestsId };
      await commit({ ...withItem(run, row), notes: addNote(run.notes, end.note) });
      if (j.status === 'failed') streak = [...streak, { reason: j.reason, cause: j.cause }];
      else if (j.status === 'done') streak = [];
      skips = j.status === 'skipped' ? skips + 1 : 0;
      if (streak.length >= run.limits.failStreak) return pause(commonCause(streak));
      if (skips >= run.limits.failStreak * SKIP_STREAK_FACTOR) {
        return pause(t(`${skips}개를 연속으로 건너뛰었습니다. 목표와 목록이 맞는지 확인하세요.`, `${skips} items in a row were skipped. Check that the goal fits the list.`));
      }
    }
    await commit({ ...run, state: 'finished', pauseReason: undefined });
    return run;
  };

  try {
    return await loop();
  } catch (e) {
    if (!(e instanceof SaveError)) throw e;
    // The table could not be written: stop here rather than go on with work that would be lost.
    show({ ...settleAfterClose(run), state: 'paused', pauseReason: t(`결과를 저장하지 못해 멈췄습니다: ${e.message}`, `Paused: the results could not be saved (${e.message}).`) });
    return run;
  }
}
