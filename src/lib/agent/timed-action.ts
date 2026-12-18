/**
 * One browser action under the 30 s limit (workspaces §5.3), with what the panel and the model must
 * know when the tab is slow: the state of the tab (§5.2), a card entry for the user, and after a
 * timeout a block on the tab until the user rechecks its state. Nothing here reloads, resends or
 * moves the user to a tab.
 */
import { timed, type ActionClock } from '../browser/action-deadline';
import { forgetSnapshot } from '../browser/delta';
import { tabHealth } from '../browser/tab-health';
import { classifyTab, issueMessage, issueOf, readTabState, type TabIssueKind, type TabState } from '../browser/tab-state';
import { t } from '../i18n';
import type { ToolContext, ToolOutput } from './tools';

/** Where a tool's call is told what to do about a tab that needs the user. */
const STATE_ADVICE = t(
  '사이드 패널에서 사용자가 `탭 보기` 또는 `상태 다시 확인`을 눌러야 합니다. 다른 탭(예: T1)에서 계속하거나 사용자에게 알려 주세요. 이 탭을 자동으로 새로고침하거나 같은 조작을 다시 보내지 마세요.',
  'The user has to press "View tab" or "Recheck state" in the side panel. Continue in another tab (e.g. T1) or tell the user. Do not reload this tab or send the same action again.',
);

const aliasOf = (ctx: ToolContext, tabId: number): string => ctx.tabs?.alias(tabId) ?? `Tab ${tabId}`;

function issueFor(ctx: ToolContext, tabId: number, kind: TabIssueKind, step: string, token: number, since: number, blocking: boolean) {
  return { tabId, alias: aliasOf(ctx, tabId), ...(ctx.workspace ? { lane: ctx.workspace.lane, owner: ctx.workspace.name } : {}), kind, step, since, blocking, token };
}

/** The tool result for a tab that cannot be acted on now; `ran` says an action was in flight whose outcome is unknown. */
export function needsUserOutput(kind: TabIssueKind, alias: string, ran: boolean): ToolOutput {
  const head = issueMessage(kind, alias);
  const outcome = ran ? t(' 보낸 조작의 실행 여부는 확인되지 않았습니다(결과 미확인).', ' Whether the action took effect is unconfirmed.') : '';
  const repeat = ran ? t(' 제출·결제·로그인·업로드처럼 이미 처리됐을 수 있는 조작은 확인 전에 반복하지 마세요.', ' Do not repeat anything that may already have gone through (submit, pay, log in, upload) before it is checked.') : '';
  return { text: `${head}.${outcome}${repeat} ${STATE_ADVICE}`, error: true, timedOut: true };
}

/**
 * Before the first action on a tab: a discarded or frozen tab gets no page call. A discarded tab's old
 * snapshot and refs are dropped. Undefined when the action may go on (closed tabs are the scope's business).
 */
export async function checkBeforeAction(ctx: ToolContext): Promise<ToolOutput | undefined> {
  const tabId = ctx.browser.tabId;
  const blocked = tabHealth.get(tabId);
  const alias = aliasOf(ctx, tabId);
  if (blocked?.blocking) return needsUserOutput(blocked.kind, alias, blocked.kind === 'timeout');
  const state: TabState = await readTabState(tabId).catch(() => classifyTab(undefined));
  if (state.condition !== 'discarded' && state.condition !== 'frozen') return undefined;
  if (state.condition === 'discarded' && ctx.memo) forgetSnapshot(ctx.memo);
  const kind = issueOf(state);
  tabHealth.set(issueFor(ctx, tabId, kind, '', tabHealth.token(), Date.now(), true));
  return needsUserOutput(kind, alias, false);
}

/** The ctx an action runs in: Stop and the limit's signal, and every wait for a person stops the clock. */
function pausing(ctx: ToolContext, clock: ActionClock, signal: AbortSignal): ToolContext {
  const hold = <A extends unknown[], R>(f: ((...a: A) => Promise<R>) | undefined) => (f ? (...a: A) => clock.whilePaused(() => f(...a)) : undefined);
  const out: ToolContext = { ...ctx, signal };
  const wrap = <K extends keyof ToolContext>(key: K) => {
    const f = ctx[key];
    if (typeof f === 'function') (out as Record<K, unknown>)[key] = hold(f as (...a: unknown[]) => Promise<unknown>);
  };
  wrap('confirm');
  wrap('confirmEval');
  wrap('confirmUpload');
  wrap('confirmResend');
  wrap('confirmIdentity');
  wrap('unlockVault');
  wrap('requestUserAction');
  return out;
}

/**
 * Runs `work` as one action of `step` ("화면 읽는 중") on the context's tab. Resolves with the work's value, or
 * with the tool result to give when the tab did not answer in time (or turned out frozen or discarded). `ms`
 * replaces the default limit for a tool whose own limit is longer.
 */
export async function runTimed<T>(ctx: ToolContext, step: string, work: (run: ToolContext, clock: ActionClock) => Promise<T>, opts: { ms?: number } = {}): Promise<{ value: T } | { out: ToolOutput }> {
  const tabId = ctx.browser.tabId;
  const token = tabHealth.token();
  const startedAt = Date.now();
  const alias = aliasOf(ctx, tabId);
  let done = false;
  const result = await timed((clock, signal) => work(pausing(ctx, clock, signal), clock), ctx.signal, {
    ...opts,
    onSlow: (elapsed, cut) => {
      void readTabState(tabId)
        .catch(() => classifyTab(undefined))
        .then((state) => {
          if (done) return;
          const kind = issueOf(state);
          const stuck = kind === 'frozen' || kind === 'discarded';
          tabHealth.set(issueFor(ctx, tabId, kind, step, token, startedAt, stuck));
          if (stuck) {
            if (kind === 'discarded' && ctx.memo) forgetSnapshot(ctx.memo);
            cut(kind);
          }
        });
    },
  });
  done = true;
  if (result.status === 'aborted') {
    tabHealth.clearIf(tabId, token);
    return { out: { text: 'Stopped by the user. Check any pending action before retrying.', aborted: true, error: true } };
  }
  if (result.status === 'ok') {
    tabHealth.clearIf(tabId, token);
    return { value: result.value };
  }
  const kind: TabIssueKind = result.status === 'cut' ? (result.why as TabIssueKind) : 'timeout';
  tabHealth.set(issueFor(ctx, tabId, kind, step, token, startedAt, true));
  return { out: needsUserOutput(kind, alias, true) };
}
