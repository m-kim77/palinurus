/**
 * Whether an item is done. The model reports through finish_item, but its word alone is not
 * taken: required values must be there and the page must not have broken while it worked.
 */
import { t } from '../i18n';
import type { ItemStatus, ResultColumn } from './types';

export interface FinishCall {
  status: 'done' | 'failed' | 'skipped';
  values: Record<string, string>;
  reason: string;
  /** What to try next time. */
  next: string;
  /** A tip for later items. */
  note?: string;
}

const MAX_VALUE_CHARS = 500;
const MAX_REASON_CHARS = 300;

const text = (v: unknown, max: number): string => (v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)).replace(/\s+/g, ' ').trim().slice(0, max);

/** The arguments of a finish_item call, or why they cannot be used (the model may call again). */
export function readFinishArgs(args: Record<string, unknown>, columns: readonly ResultColumn[]): { ok: true; finish: FinishCall } | { ok: false; error: string } {
  const status = String(args.status ?? '').toLowerCase();
  if (status !== 'done' && status !== 'failed' && status !== 'skipped') return { ok: false, error: 'status must be "done", "failed" or "skipped".' };
  const given = args.values && typeof args.values === 'object' && !Array.isArray(args.values) ? (args.values as Record<string, unknown>) : {};
  const byLower = new Map(Object.entries(given).map(([k, v]) => [k.trim().toLowerCase(), v]));
  const values: Record<string, string> = {};
  for (const c of columns) {
    const v = text(byLower.get(c.name.toLowerCase()), MAX_VALUE_CHARS);
    if (v) values[c.name] = v;
  }
  const reason = text(args.reason, MAX_REASON_CHARS);
  // A skip closes an item with nothing to check it against, so it has to say why.
  if (status === 'skipped' && !reason) return { ok: false, error: 'A skipped item needs a reason: say why it does not apply.' };
  return { ok: true, finish: { status, values, reason, next: text(args.next_try, MAX_REASON_CHARS), note: text(args.note, MAX_REASON_CHARS) } };
}

/** What one try at an item left behind. */
export interface WorkOutcome {
  finish?: FinishCall;
  /** How the agent run ended (answer, max-steps, repeating, declined, error, aborted), or 'site-limit', 'timeout', 'tab-gone'. */
  endReason: string;
  error?: string;
  /** The risky control the run stopped at without asking anyone. */
  needsCheck?: string;
  /** 5xx responses, requests that failed outright and uncaught exceptions collected during the try. */
  serious: string[];
  /** A work log of this try was stored. */
  logged?: boolean;
  /** The requests of this try were kept (developer tools). */
  requestsId?: string;
}

/** Why an item failed, for telling a run of failures apart. */
export type FailCause = 'reported' | 'missing' | 'evidence' | 'limit' | 'site-limit' | 'model-error' | 'declined';

export interface Judgement {
  status: Exclude<ItemStatus, 'waiting' | 'running'>;
  values: Record<string, string>;
  reason: string;
  next: string;
  cause?: FailCause;
}

const fail = (cause: FailCause, reason: string, finish?: FinishCall): Judgement => ({ status: 'failed', cause, values: finish?.values ?? {}, reason, next: finish?.next ?? '' });

function withoutFinish(o: WorkOutcome): Judgement {
  if (o.endReason === 'site-limit') return fail('site-limit', o.error || t('사이트 제한에 걸렸습니다.', 'Stopped by the site limit.'));
  if (o.endReason === 'error') return fail('model-error', o.error || t('실행 중 오류가 났습니다.', 'The run failed.'));
  if (o.endReason === 'declined') return fail('declined', t('사용자가 동작을 거절했습니다.', 'The user declined an action.'));
  if (o.endReason === 'timeout') return fail('limit', t('항목 시간 한도 안에 끝내지 못했습니다.', 'Did not finish within the time limit of an item.'));
  if (o.endReason === 'max-steps') return fail('limit', t('단계 한도 안에 끝내지 못했습니다.', 'Did not finish within the step limit.'));
  if (o.endReason === 'repeating') return fail('limit', t('같은 동작을 되풀이하다 멈췄습니다.', 'Stopped after repeating the same action.'));
  return fail('reported', t('finish_item으로 결과를 보고하지 않고 끝냈습니다.', 'Ended without reporting through finish_item.'));
}

export function judgeItem(o: WorkOutcome, columns: readonly ResultColumn[]): Judgement {
  if (o.needsCheck) {
    return { status: 'needs-check', values: o.finish?.values ?? {}, reason: t(`위험 버튼 "${o.needsCheck}" 앞에서 멈췄습니다. 직접 확인하세요.`, `Stopped before the risky control "${o.needsCheck}". Check it yourself.`), next: '' };
  }
  const f = o.finish;
  if (o.endReason === 'timeout') return withoutFinish(o);
  if (!f || o.endReason !== 'answer') return withoutFinish(o);
  if (f.status === 'failed') return fail('reported', f.reason || t('모델이 실패로 보고했습니다.', 'The model reported a failure.'), f);
  if (f.status === 'skipped') return { status: 'skipped', values: f.values, reason: f.reason, next: '' };
  const missing = columns.filter((c) => c.required && !f.values[c.name]).map((c) => c.name);
  if (missing.length) return fail('missing', t(`필수 값이 비어 있습니다: ${missing.join(', ')}`, `Required values are empty: ${missing.join(', ')}`), f);
  if (o.serious.length) {
    const first = o.serious[0] + (o.serious.length > 1 ? ` (+${o.serious.length - 1})` : '');
    return fail('evidence', t(`모델은 완료라고 했지만 실행 중 오류가 수집됐습니다: ${first}`, `The model said done, but errors were collected while it worked: ${first}`), f);
  }
  return { status: 'done', values: f.values, reason: f.reason, next: '' };
}
