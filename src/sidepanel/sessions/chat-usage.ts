// The direct chat's usage line (session-screen §5.2). Pure: counts from the chat's own answers and from the usage store.
import { t } from '../../lib/i18n';
import type { RunRecord } from '../../lib/usage/store';
import type { UIItem } from '../components/chatItems';

const K = 1000;
const M = 1_000_000;

/** 950 → "950", 12 400 → "12.4k", 1 200 000 → "1.2M". */
export function formatTokens(n: number): string {
  const v = Math.max(0, Math.round(n));
  if (v < K) return String(v);
  if (v < M) return `${(v / K).toFixed(1).replace(/\.0$/, '')}k`;
  return `${(v / M).toFixed(1).replace(/\.0$/, '')}M`;
}

/** "This conversation": the sum of the per-answer statistics kept with the chat's answers. */
export function conversationTokens(items: readonly UIItem[]): number {
  let sum = 0;
  for (const it of items) if (it.kind === 'assistant' && it.stats) sum += it.stats.promptTokens + it.stats.outputTokens;
  return sum;
}

/** The last answer's speed, when the connection told it (a local model). */
export function lastTokPerSec(items: readonly UIItem[]): number | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === 'assistant' && it.stats) return it.stats.tokPerSec;
  }
  return undefined;
}

/**
 * "This month": the usage store's tokens since the first of the calendar month, from this browser only. Runs of
 * local servers (Ollama) and replays use no paid API, so they do not count.
 */
export function monthTokens(records: readonly RunRecord[], now = Date.now()): number {
  const d = new Date(now);
  const from = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
  let sum = 0;
  for (const r of records) {
    if (r.at < from || r.providerKind === 'ollama' || r.providerKind === 'replay') continue;
    sum += r.promptTokens + r.outputTokens;
  }
  return sum;
}

/** The line under the composer: an API connection shows tokens, a local one says it is free and how fast the last answer was. */
export function usageLine(p: { local: boolean; items: readonly UIItem[]; month: number }): string {
  if (p.local) {
    const speed = lastTokPerSec(p.items);
    const free = t('로컬 · 무료', 'Local · free');
    return speed ? `${free} · ${t(`지난 답 ${Math.round(speed)} 토큰/초`, `last answer ${Math.round(speed)} tok/s`)}` : free;
  }
  return t(`이 대화 ${formatTokens(conversationTokens(p.items))} 토큰 · 이번 달 ${formatTokens(p.month)} 토큰`, `This chat ${formatTokens(conversationTokens(p.items))} tokens · this month ${formatTokens(p.month)} tokens`);
}

/** Shown when the API line is opened: Palinurus counts what it sent, it never reads a balance. */
export const balanceNote = (): string =>
  t('잔액과 요금 한도는 그 서비스의 계정 화면에서 확인하세요. Palinurus는 잔액을 조회하지 않고, 이 브라우저에서 보낸 것만 셉니다.', 'Check your balance and spending limit on that service\'s account page. Palinurus does not look up a balance and counts only what this browser sent.');
