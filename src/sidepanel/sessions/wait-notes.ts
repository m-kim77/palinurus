// What the session screen tells the user when a session waits on them, without React or Chrome
// (workspaces §7): which waits count, what the badge and the notification say, and when the
// finished or stuck delegate of a session is held until the user has looked at the session.
import type { LaneColor, LaneId } from '../../lib/lane';
import { t } from '../../lib/i18n';
import type { StripSource } from './screen-model';

/** Approval, help and folder waits come from the lane's pending list; the rest from the session itself. */
export type NoteKind = 'approval' | 'help' | 'folder' | 'blocked' | 'delegate-done' | 'delegate-stuck';

export interface WaitEntry {
  /** One per wait: the lane and the pending item, or the lane and the run. */
  key: string;
  lane: LaneId;
  name: string;
  color: LaneColor;
  kind: NoteKind;
}

export const LANE_NOTE_PREFIX = 'palinurus-lane:';
export const BADGE_NOTE_PREFIX = 'wait:';

export const noteIdOf = (entry: Pick<WaitEntry, 'key'>): string => `${LANE_NOTE_PREFIX}${entry.key}`;

/** The waits the lanes and the chat views list now: one entry per pending item, one per stuck session. */
export function stateWaits(sources: readonly StripSource[]): WaitEntry[] {
  return sources.flatMap((s): WaitEntry[] => {
    if (s.facts.done) return [];
    const base = { lane: s.lane, name: s.name, color: s.color };
    const pending = s.facts.pending.map((p): WaitEntry => ({ ...base, key: `${s.lane}:${p.id}`, kind: p.kind }));
    return s.facts.blocked ? [...pending, { ...base, key: `${s.lane}:blocked`, kind: 'blocked' }] : pending;
  });
}

/** A delegated run as the panel sees it. */
export interface RunFacts {
  run: string;
  state: string;
  reason?: string;
  /** The stuck diagnosis exists: the run stopped for something the user has to fix. */
  blockedBy?: unknown;
}

export interface RunEnd {
  run: string;
  stuck: boolean;
}

/**
 * The runs that ended since `seen`: a run the user stopped does not count (they know), a run that
 * was diagnosed as stuck is "stuck", any other is "finished".
 */
export function newRunEnds(records: readonly RunFacts[], seen: ReadonlySet<string>): RunEnd[] {
  return records
    .filter((r) => r.state === 'done' && !seen.has(r.run) && r.reason !== 'aborted')
    .map((r) => ({ run: r.run, stuck: r.blockedBy !== undefined || r.reason === 'needs-user' }));
}

/** The held entry of a run that ended on session `lane`. */
export function runEndEntry(end: RunEnd, source: Pick<StripSource, 'lane' | 'name' | 'color'>): WaitEntry {
  return { lane: source.lane, name: source.name, color: source.color, key: `${source.lane}:run:${end.run}`, kind: end.stuck ? 'delegate-stuck' : 'delegate-done' };
}

/** Held entries stay until the user has the session on screen, or until the session is gone. */
export function keepHeld(held: readonly WaitEntry[], current: LaneId | undefined, known: ReadonlySet<LaneId>): WaitEntry[] {
  return held.filter((e) => e.lane !== current && known.has(e.lane));
}

/** All the waits to show: the sessions' own, then the held ones. */
export const allWaits = (sources: readonly StripSource[], held: readonly WaitEntry[]): WaitEntry[] => [...stateWaits(sources), ...held];

/** What the badge counts: every wait of every session. */
export const badgeCount = (waits: readonly WaitEntry[]): number => waits.length;

export interface WaitDiff {
  added: WaitEntry[];
  /** The keys that no longer wait: their notification and badge count go. */
  removed: string[];
}

export function diffWaits(before: ReadonlySet<string>, now: readonly WaitEntry[]): WaitDiff {
  const keys = new Set(now.map((e) => e.key));
  return { added: now.filter((e) => !before.has(e.key)), removed: [...before].filter((k) => !keys.has(k)) };
}

/**
 * Whether the user is already looking at this wait: the panel has focus and shows the session (its
 * card is on screen). A CLI user in the terminal has no focus on the panel, and is told.
 */
export const isWatching = (entry: Pick<WaitEntry, 'lane'>, current: LaneId | undefined, panelFocused: boolean): boolean =>
  panelFocused && entry.lane === current;

const COLOR_NAMES: Record<LaneColor, [string, string]> = {
  blue: ['파란', 'blue'],
  purple: ['보라', 'purple'],
  orange: ['주황', 'orange'],
  green: ['초록', 'green'],
  cyan: ['청록', 'cyan'],
  grey: ['회색', 'grey'],
  pink: ['분홍', 'pink'],
  yellow: ['노란', 'yellow'],
};

const KIND_TEXT: Record<NoteKind, [string, string]> = {
  approval: ['승인을 기다립니다', 'is waiting for your approval'],
  help: ['도움이 필요합니다', 'needs your help'],
  folder: ['폴더 허용을 기다립니다', 'is waiting for a folder to be allowed'],
  blocked: ['작업이 막혔습니다', 'is stuck'],
  'delegate-done': ['위임한 작업이 끝났습니다', 'has a delegated task that finished'],
  'delegate-stuck': ['위임한 작업이 막혔습니다', 'has a delegated task that is stuck'],
};

/** "Claude Code ①(파란 묶음)이 승인을 기다립니다": the session's name and its group's colour, then what it waits for. */
export function noteMessage(entry: Pick<WaitEntry, 'name' | 'color' | 'kind'>): string {
  const [ko, en] = COLOR_NAMES[entry.color];
  const [koText, enText] = KIND_TEXT[entry.kind];
  return t(`${entry.name}(${ko} 묶음): ${koText}.`, `${entry.name} (${en} group) ${enText}.`);
}
