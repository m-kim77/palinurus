/**
 * What a session can wait on the user for (workspaces §7), most urgent first. The tab group's red
 * title, the waiting strip and the notification all name the kind with the same short label.
 */
import { t } from '../i18n';

export type WaitKind = 'approval' | 'help' | 'folder' | 'blocked' | 'delegate-stuck' | 'delegate-done';

export const WAIT_URGENCY: readonly WaitKind[] = ['approval', 'help', 'folder', 'blocked', 'delegate-stuck', 'delegate-done'];

/** The most urgent of the kinds, or undefined for none. */
export function mostUrgent(kinds: Iterable<WaitKind>): WaitKind | undefined {
  const present = new Set(kinds);
  return WAIT_URGENCY.find((k) => present.has(k));
}

/** "승인 대기": the short label after the session's name. */
export function waitKindLabel(kind: WaitKind): string {
  switch (kind) {
    case 'approval':
      return t('승인 대기', 'Waiting for approval');
    case 'help':
      return t('도움 필요', 'Needs your help');
    case 'folder':
      return t('폴더 허용 대기', 'Waiting for a folder');
    case 'blocked':
      return t('막힘', 'Blocked');
    case 'delegate-stuck':
      return t('위임 막힘', 'Delegate stuck');
    case 'delegate-done':
      return t('위임 결과', 'Delegate result');
  }
}
