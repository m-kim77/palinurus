// What the session tab row needs to decide, without React or Chrome (session-screen §2, §6 and
// workspaces §6.1): the status dot of a session, the order of the ▾ list, and which session the
// panel follows when the user switches browser tabs.
import { t } from '../../lib/i18n';
import type { Lane, LaneColor, LaneId, TabId } from '../../lib/lane';

export type SessionDot = 'green' | 'orange' | 'red' | 'none';

/** What a session is doing, most urgent first. */
export type SessionStatus = 'approval' | 'help' | 'folder' | 'blocked' | 'waiting' | 'running' | 'delegating' | 'paused' | 'idle' | 'ended';

/**
 * The parts of a lane the dot reads, plus two flags the lane does not carry.
 * `blocked`: the session is stuck ("막힘"), for example its run stopped for lack of a tab.
 * `delegating`: it handed work to another model and waits for it.
 * `awaitingTab` is left out on purpose: an empty chat lane has it set while idle, and that must stay green.
 */
export interface SessionFacts extends Pick<Lane, 'activity' | 'pending' | 'done'> {
  blocked?: boolean;
  delegating?: boolean;
}

export function sessionStatus(f: SessionFacts): SessionStatus {
  if (f.done) return 'ended';
  if (f.pending.some((p) => p.kind === 'approval')) return 'approval';
  if (f.pending.some((p) => p.kind === 'help')) return 'help';
  if (f.pending.some((p) => p.kind === 'folder')) return 'folder';
  if (f.blocked) return 'blocked';
  if (f.activity === 'waiting') return 'waiting';
  if (f.delegating) return 'delegating';
  if (f.activity === 'running') return 'running';
  if (f.activity === 'paused') return 'paused';
  return 'idle';
}

const DOT: Record<SessionStatus, SessionDot> = {
  approval: 'red',
  help: 'red',
  folder: 'red',
  blocked: 'red',
  waiting: 'orange',
  running: 'orange',
  delegating: 'orange',
  paused: 'orange',
  idle: 'green',
  ended: 'none',
};

/**
 * Green: idle. Orange: working, delegating, paused, or waiting for a response with nothing for the user to answer.
 * Red: waiting for the user (approval, help, folder) or stuck. None: the session ended.
 */
export function sessionDot(f: SessionFacts): SessionDot {
  return DOT[sessionStatus(f)];
}

export function statusLabel(status: SessionStatus): string {
  switch (status) {
    case 'approval':
      return t('승인 대기', 'Waiting for approval');
    case 'help':
      return t('도움 필요', 'Needs your help');
    case 'folder':
      return t('폴더 허용 대기', 'Waiting for a folder');
    case 'blocked':
      return t('막힘', 'Blocked');
    case 'waiting':
      return t('응답 기다리는 중', 'Waiting for a response');
    case 'running':
      return t('작업 중', 'Working');
    case 'delegating':
      return t('위임 중', 'Delegating');
    case 'paused':
      return t('일시정지', 'Paused');
    case 'idle':
      return t('쉬는 중', 'Idle');
    case 'ended':
      return t('종료됨', 'Ended');
  }
}

/** Approval and help waits (and folder requests): the user has to answer these, so they head the ▾ list. */
export function needsUser(f: SessionFacts): boolean {
  const s = sessionStatus(f);
  return s === 'approval' || s === 'help' || s === 'folder';
}

/** The ▾ list: sessions that wait for the user first, then the rest. Each group keeps its given order. Does not change the input. */
export function orderSessions<T extends SessionFacts>(sessions: readonly T[]): T[] {
  return [...sessions.filter(needsUser), ...sessions.filter((s) => !needsUser(s))];
}

/** CSS colours for the lane colour names, for the square before a session's name. Close to Chrome's tab group colours and the mockup's palette, but not copied from it. */
export const LANE_COLOR_CSS: Readonly<Record<LaneColor, string>> = {
  blue: '#3b6fd6',
  purple: '#8a5cd6',
  orange: '#d98a1e',
  green: '#2f9e57',
  cyan: '#187e80',
  grey: '#667788',
  pink: '#ca65a4',
  yellow: '#b8a21f',
};

/** How long an activation the extension made itself still counts as its own (ws4-plan §3, question 9). */
export const EXTENSION_SWITCH_WINDOW_MS = 1000;

/** A browser tab the extension itself brought to the front, and when (ms). */
export interface ExtensionSwitch {
  tab: TabId;
  at: number;
}

export function isExtensionSwitch(tab: TabId, own: readonly ExtensionSwitch[], now: number, windowMs = EXTENSION_SWITCH_WINDOW_MS): boolean {
  return own.some((s) => s.tab === tab && now - s.at >= 0 && now - s.at <= windowMs);
}

export interface FollowInput {
  /** The browser tab that just became active, and the browser window it is in. */
  activated: TabId;
  windowId: number;
  /** The browser window this panel belongs to: a switch in any other window is not about this panel. */
  panelWindowId: number;
  /** The lane that owns a tab, if any. */
  laneOf: (tab: TabId) => LaneId | undefined;
  /** The session the panel shows now. */
  current: LaneId | undefined;
  /** The lanes that have a tab in the session row. Delegations and automation runs have none. */
  sessions: readonly LaneId[];
  /** Tabs the extension activated lately: those switches are not the user's. */
  own: readonly ExtensionSwitch[];
  now: number;
}

export interface FollowResult {
  /** The session to switch to, or undefined to stay. */
  lane: LaneId | undefined;
  /** The extension's recorded switches to keep: the one this event matched is used up and expired ones are dropped. */
  own: readonly ExtensionSwitch[];
}

/**
 * The session the panel should switch to after a browser tab became active.
 * It stays when the switch was in another window, when the extension made it, when nobody owns the
 * tab, when the owner has no tab in the row, and when the panel already shows the owner.
 * A recorded extension switch covers one event only: a later switch by the user to the same tab is followed.
 */
export function followedSession(i: FollowInput): FollowResult {
  const fresh = i.own.filter((s) => i.now - s.at <= EXTENSION_SWITCH_WINDOW_MS);
  if (i.windowId !== i.panelWindowId) return { lane: undefined, own: fresh };
  const hit = fresh.findIndex((s) => s.tab === i.activated && i.now - s.at >= 0);
  if (hit >= 0) return { lane: undefined, own: fresh.filter((_, n) => n !== hit) };
  const lane = i.laneOf(i.activated);
  if (lane === undefined || lane === i.current || !i.sessions.includes(lane)) return { lane: undefined, own: fresh };
  return { lane, own: fresh };
}
