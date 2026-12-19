/**
 * A delegated run's waits for a person (§4.7): approval cards and the user's help (request_user_action,
 * a CAPTCHA). Each wait stops the run's clock, has its own deadline, and ends the run with a timeout
 * when it expires; an answer that comes after that is ignored. With no one to ask, the run ends as needs-user.
 */
import type { AskChoice, AskKind, AskOffer, ConfirmChoice } from '../agent/allow';
import type { CaptchaNotice, CaptchaNoticeHandle } from '../agent/captcha-check';
import type { UserActionReason, UserActionResult } from '../agent/tools';
import type { IdentityApprovalRequest, IdentityConfirm, IdentityDecision } from '../identity/fill';
import type { RunClock, Timers } from './clock';
import type { DelegateWait } from './types';

export interface ApprovalQuestion {
  what: string;
  kind: AskKind;
  host?: string;
  offer?: AskOffer;
}

export interface HelpRequest {
  reason: UserActionReason;
  choices?: readonly string[];
  message: string;
}

/** The panel side of delegated runs: where approval cards and help requests go. `signal` ends when the card is void: the wait expired or the run ended (a notice is closed then, whatever the page check is doing). */
export interface DelegateUser {
  ask(run: string, q: ApprovalQuestion, signal: AbortSignal): Promise<ConfirmChoice>;
  /** Absent: nobody can be asked for help, and a run that needs it ends as needs-user. */
  help?(run: string, req: HelpRequest, signal: AbortSignal): Promise<UserActionResult>;
  /** Absent: as for help. */
  captcha?(run: string, notice: CaptchaNotice, signal: AbortSignal): CaptchaNoticeHandle;
  /** Absent: fill_identity uses pre-approved sites only. */
  confirmIdentity?(run: string, req: IdentityApprovalRequest, signal: AbortSignal): Promise<IdentityDecision>;
}

/** What the waits need of the run. */
export interface WaitHost {
  run: string;
  signal: AbortSignal;
  clock: RunClock;
  timers: Timers;
  limitMs: number;
  /** Masks the message kept in the record. */
  mask: (s: string) => string;
  /** A wait started, ended or expired. */
  changed(type: 'start' | 'end' | 'expired', wait: DelegateWait): void;
  /** Ends the run: a wait expired, or nobody can help. */
  end(reason: 'timeout' | 'needs-user', scope?: 'approval' | 'user'): void;
}

/** A run's wait hooks for its ToolContext, and the user's latest "done, go on" for waitIfPaused. */
export interface RunWaits {
  ask: AskChoice;
  requestUserAction: (reason: UserActionReason, message: string, choices?: readonly string[]) => Promise<UserActionResult>;
  captchaNotice: (notice: CaptchaNotice) => CaptchaNoticeHandle;
  confirmIdentity?: IdentityConfirm;
  /**
   * Once after the user helped: the help as a resume, so the calls left in the same reply are not
   * run and the page is read again before the model goes on (§4.3). Null otherwise.
   */
  takeResume(): UserActionResult | null;
}

interface Opened {
  wait: DelegateWait;
  signal: AbortSignal;
  /** Settles when the wait expires or the run stops. */
  over: Promise<void>;
  close(): void;
}

function opener(host: WaitHost) {
  let seq = 0;
  return (kind: DelegateWait['kind'], reason: string, message: string): Opened => {
    const wait: DelegateWait = { id: `w${++seq}`, kind, reason, message: host.mask(message), deadline: host.timers.now() + host.limitMs };
    const ctrl = new AbortController();
    let done = false;
    let release = (): void => undefined;
    const over = new Promise<void>((resolve) => (release = resolve));
    const finish = (type: 'end' | 'expired') => {
      if (done) return;
      done = true;
      host.timers.clear(timer);
      host.signal.removeEventListener('abort', onStop);
      ctrl.abort();
      host.clock.resume();
      host.changed(type, wait);
      release();
    };
    const onStop = () => finish('end');
    const timer = host.timers.set(() => {
      finish('expired');
      host.end('timeout', kind);
    }, host.limitMs);
    host.clock.pause();
    host.changed('start', wait);
    host.signal.addEventListener('abort', onStop);
    if (host.signal.aborted) finish('end');
    return { wait, signal: ctrl.signal, over, close: () => finish('end') };
  };
}

/** The answer, or `fallback` when the wait expires or the run stops first. */
async function guarded<T>(open: Opened, call: (signal: AbortSignal) => Promise<T>, fallback: T): Promise<T> {
  if (open.signal.aborted) return fallback;
  try {
    const answer = await Promise.race([call(open.signal).catch(() => fallback), open.over.then(() => fallback)]);
    return open.signal.aborted ? fallback : answer;
  } finally {
    open.close();
  }
}

export function runWaits(host: WaitHost, user: DelegateUser): RunWaits {
  const open = opener(host);
  let resume: UserActionResult | null = null;
  const nobody = <T>(value: T): T => {
    host.end('needs-user');
    return value;
  };
  const ask: AskChoice = (what, kind, h, offer) =>
    guarded(open('approval', kind, what), (signal) => user.ask(host.run, { what, kind, ...(h ? { host: h } : {}), ...(offer ? { offer } : {}) }, signal), 'deny' as ConfirmChoice);
  const requestUserAction = async (reason: UserActionReason, message: string, choices?: readonly string[]): Promise<UserActionResult> => {
    const help = user.help;
    if (!help) return nobody({ resumed: false });
    const res = await guarded(open('user', reason, message), (signal) => help(host.run, { reason, message, ...(choices ? { choices } : {}) }, signal), { resumed: false } as UserActionResult);
    if (res.resumed && !host.signal.aborted) resume = res;
    return res;
  };
  const captchaNotice = (notice: CaptchaNotice): CaptchaNoticeHandle => {
    const surface = user.captcha;
    if (!surface) {
      nobody(undefined);
      return { skipped: new Promise(() => undefined), close: () => undefined };
    }
    const opened = open('user', 'captcha', `${notice.label}: ${notice.tabTitle}`);
    const inner = surface(host.run, notice, opened.signal);
    let closed = false;
    let skipped = false;
    // The notice goes when the wait ends for any reason (expired, stopped, cut off), not only when the page check returns.
    const closeNotice = () => {
      if (closed) return;
      closed = true;
      try {
        inner.close();
      } catch {
        // a panel that cannot close its notice does not stop the run
      }
    };
    opened.signal.addEventListener('abort', closeNotice);
    void inner.skipped.then(() => (skipped = true), () => undefined);
    if (opened.signal.aborted) closeNotice();
    return {
      skipped: inner.skipped,
      close: () => {
        // Skip is the user giving up on it: not a "resumed" run (the page check told the model to stop).
        const helped = !skipped && !opened.signal.aborted && !host.signal.aborted;
        closeNotice();
        if (helped) resume = { resumed: true };
        opened.close();
      },
    };
  };
  const identity = user.confirmIdentity;
  const confirmIdentity: IdentityConfirm | undefined = identity
    ? (req) => guarded(open('approval', 'identity', req.formTitle || req.origin), (signal) => identity(host.run, req, signal), { choice: 'deny' } as IdentityDecision)
    : undefined;
  const takeResume = (): UserActionResult | null => {
    const r = resume;
    resume = null;
    return r;
  };
  return { ask, requestUserAction, captchaNotice, ...(confirmIdentity ? { confirmIdentity } : {}), takeResume };
}
