// The helper's limit windows ("5h", "weekly") as the rows LimitsSection shows.
import { t } from '../../lib/i18n';
import type { LimitWindow } from '../../lib/native/protocol';
import type { LimitRow } from './limits';

const WINDOW_NAME = /^(\d+)([mhd])$/;

/** "5h" is "5시간", "weekly" is "주간"; a window name this does not know is shown as the helper sent it. */
export function limitLabel(window: string): string {
  if (window === 'weekly') return t('주간', 'Weekly');
  const m = WINDOW_NAME.exec(window);
  if (!m) return window;
  const n = Number(m[1]);
  if (m[2] === 'h') return t(`${n}시간`, `${n}h`);
  if (m[2] === 'd') return t(`${n}일`, `${n}d`);
  return t(`${n}분`, `${n}m`);
}

export function limitRows(windows: readonly LimitWindow[] | undefined): LimitRow[] {
  return (windows ?? []).map((w) => ({
    label: limitLabel(w.window),
    usedPercent: w.used_percent,
    ...(w.resets_at_ms !== undefined ? { resetsAt: w.resets_at_ms } : {}),
  }));
}
