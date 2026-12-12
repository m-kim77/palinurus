/**
 * After an action the page is often the same page with a few changed values (a
 * typed field, a ticked box). Re-sending the whole 3–4k-token snapshot costs a
 * full prompt re-read on the server; a short "what changed" block does not.
 */
import type { PageDetail } from '../read/detail';

export const CHANGES_OPEN = '<page_changes>';
export const CHANGES_CLOSE = '</page_changes>';

/** The last full snapshot the model saw in a conversation (history pruning keeps exactly that one). */
export interface SnapshotMemo {
  tabId?: number;
  text?: string;
  /** The detail level `text` was taken at: a diff against a snapshot of another level would name refs the model does not hold. Absent: standard. */
  detail?: PageDetail;
}

/** Records the full snapshot the model now holds as the baseline of later diffs. */
export function rememberSnapshot(memo: SnapshotMemo, tabId: number, text: string, detail: PageDetail = 'standard'): void {
  memo.tabId = tabId;
  memo.text = text;
  memo.detail = detail;
}

/** Forgets the baseline: the next action result is a whole snapshot. */
export function forgetSnapshot(memo: SnapshotMemo): void {
  memo.tabId = undefined;
  memo.text = undefined;
  memo.detail = undefined;
}

/** Whether a new snapshot of `detail` on `tabId` may be sent as a diff against the memo. */
export function canDiff(memo: SnapshotMemo | undefined, tabId: number, detail: PageDetail): memo is SnapshotMemo & { text: string } {
  return !!memo?.text && memo.tabId === tabId && (memo.detail ?? 'standard') === detail;
}

const MAX_CHANGED = 15;
const ELEMENT_LINE = /^\[(\d+)\] (\S+)/;
const META_LINE = /^(Viewport|Focused): /;

/**
 * A `<page_changes>` block when `next` has the same URL, the same elements and
 * the same visible text as `prev` (only values, states, focus or scroll
 * position changed), or null when the model needs a full snapshot.
 */
export function diffSnapshot(prev: string, next: string): string | null {
  if (prev === next) {
    return `${CHANGES_OPEN}\nThe page did not change (same URL, same elements, same text): the latest snapshot is still current.\n${CHANGES_CLOSE}`;
  }
  // Focus comes and goes between snapshots; compare it separately so it does not shift the lines.
  const split = (s: string) => {
    const lines = s.split('\n');
    return { lines: lines.filter((l) => !l.startsWith('Focused: ')), focus: lines.find((l) => l.startsWith('Focused: ')) };
  };
  const a = split(prev);
  const b = split(next);
  if (a.lines.length !== b.lines.length) return null;
  const changed: string[] = [];
  for (let i = 0; i < a.lines.length; i++) {
    const la = a.lines[i];
    const lb = b.lines[i];
    if (la === lb) continue;
    if (la.startsWith('URL: ') || la.startsWith('Title: ')) return null;
    const ea = ELEMENT_LINE.exec(la);
    const eb = ELEMENT_LINE.exec(lb);
    if (ea || eb) {
      // Same ref and role on both sides: a changed value/state. Anything else means elements moved.
      if (!ea || !eb || ea[1] !== eb[1] || ea[2] !== eb[2]) return null;
    } else if (!META_LINE.test(la) || !META_LINE.test(lb)) {
      return null; // visible text changed: the model should see the page again
    }
    changed.push(lb);
    if (changed.length > MAX_CHANGED) return null;
  }
  if (a.focus !== b.focus) changed.push(b.focus ?? 'Focused: (nothing)');
  return [
    CHANGES_OPEN,
    'Same URL, same elements and same text as the latest page snapshot; only these lines changed (every other ref is still valid):',
    ...changed,
    CHANGES_CLOSE,
  ].join('\n');
}
