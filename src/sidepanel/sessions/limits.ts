// Remaining-limit rows of a CLI account (session-screen §5.1, ws4-plan D7). Pure.
// The helper sends only a percentage and a time per window; a row with anything else is not shown.
import { t } from '../../lib/i18n';

export interface LimitRow {
  /** The window as the user knows it: "5시간", "주간". */
  label: string;
  /** Percent of the window already used, 0 to 100. */
  usedPercent: number;
  /** When the window resets, in milliseconds since the epoch (not seconds: a value below 1e11 is refused as a probable seconds value). */
  resetsAt?: number;
}

export type LimitLevel = 'ok' | 'low' | 'out';

/** Remaining at or below this is orange. */
export const LOW_REMAINING_PERCENT = 30;
/** Remaining at or below this is red. */
export const OUT_REMAINING_PERCENT = 5;
export const MAX_LIMIT_ROWS = 6;
/** Smaller epoch values are seconds (1e11 s is year 5138, 1e11 ms is 1973), so they are refused rather than shown as 1970. */
export const MIN_EPOCH_MS = 1e11;

export function limitLevel(remainingPercent: number): LimitLevel {
  if (remainingPercent <= OUT_REMAINING_PERCENT) return 'out';
  if (remainingPercent <= LOW_REMAINING_PERCENT) return 'low';
  return 'ok';
}

export interface LimitView {
  label: string;
  usedPercent: number;
  remainingPercent: number;
  /** Nothing left by the real value (not the rounded one): 99.6% used is not exhausted. */
  exhausted: boolean;
  level: LimitLevel;
  /** "2시간 40분 뒤" or "12월 21일 03:31"; absent when the time is missing, wrong or already past. */
  resetText?: string;
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const pad = (n: number) => String(n).padStart(2, '0');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function formatReset(at: number | undefined, now: number): string | undefined {
  if (typeof at !== 'number' || !Number.isFinite(at) || at < MIN_EPOCH_MS || at <= now) return undefined;
  const diff = at - now;
  if (diff < DAY) {
    const minutes = Math.max(1, Math.ceil(diff / MINUTE));
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    if (h === 0) return t(`${m}분 뒤`, `in ${m}m`);
    return m === 0 ? t(`${h}시간 뒤`, `in ${h}h`) : t(`${h}시간 ${m}분 뒤`, `in ${h}h ${m}m`);
  }
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return undefined;
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return t(`${d.getMonth() + 1}월 ${d.getDate()}일 ${time}`, `${MONTHS[d.getMonth()]} ${d.getDate()}, ${time}`);
}

/** The rows worth showing: rows with a label and a percentage from 0 to 100 only. The numbers are whole percents. */
export function limitViews(rows: readonly LimitRow[] | null | undefined, now: number): LimitView[] {
  if (!Array.isArray(rows)) return [];
  const out: LimitView[] = [];
  for (const row of rows) {
    if (out.length >= MAX_LIMIT_ROWS) break;
    const used = row?.usedPercent;
    if (typeof row?.label !== 'string' || !row.label.trim()) continue;
    if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100) continue;
    const remainingPercent = Math.round(100 - used);
    out.push({
      label: row.label.trim(),
      usedPercent: 100 - remainingPercent,
      remainingPercent,
      exhausted: used >= 100,
      level: limitLevel(remainingPercent),
      resetText: formatReset(row.resetsAt, now),
    });
  }
  return out;
}
