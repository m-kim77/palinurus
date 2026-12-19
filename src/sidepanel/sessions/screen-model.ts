// What the session screen decides without React or Chrome (session-screen §2 and §3.2, workspaces
// §6.3 and §7.1): the work-target row's tabs, the "이 탭 넣기" sheet, the other-session waiting
// strip, and which cards belong on which session's screen.
import { mostUrgent, WAIT_URGENCY, waitKindLabel, type Lane, type LaneColor, type LaneId, type PendingItem, type TabId, type WaitKind } from '../../lib/lane';
import { t } from '../../lib/i18n';
import type { BridgeCard } from '../card-queue';
import { sessionStatus, statusLabel, type SessionFacts, type SessionStatus } from './model';
import { allWaits, type WaitEntry } from './wait-notes';

// ---- Which session a lane is shown as -------------------------------------------------------

/** A delegated run has no screen of its own: its tabs, waits and cards belong to the session that asked for it. */
export function screenLaneId(get: (id: LaneId) => Lane | undefined, id: LaneId): LaneId {
  const owner = get(id)?.owner;
  return owner?.kind === 'delegate' ? owner.parent : id;
}

/** The waits a direct chat view has that its lane does not list: an approval, a CAPTCHA, a vault unlock, an identity confirm. */
export interface ChatWaits {
  pending?: unknown;
  captchaPending?: unknown;
  unlockPending?: unknown;
  identityPending?: unknown;
}

export function chatPending(c: ChatWaits): PendingItem[] {
  return [
    ...(c.pending ? [{ id: 'chat-approval', kind: 'approval' as const }] : []),
    ...(c.identityPending ? [{ id: 'chat-identity', kind: 'approval' as const }] : []),
    ...(c.captchaPending ? [{ id: 'chat-captcha', kind: 'help' as const }] : []),
    ...(c.unlockPending ? [{ id: 'chat-unlock', kind: 'help' as const }] : []),
  ];
}

/**
 * What the session `id` is doing, for its dot and the strip: its own lane, plus the waits of the
 * live delegated runs it asked for (their cards show on its screen), plus `extra` waits (a chat view's).
 * `opts.callRunning`: a call of this session is in flight (the bridge's record is 'running').
 * Undefined when no such lane exists.
 */
export function sessionFacts(lanes: readonly Lane[], id: LaneId, extra: readonly PendingItem[] = [], opts: { callRunning?: boolean } = {}): SessionFacts | undefined {
  const lane = lanes.find((l) => l.id === id);
  if (!lane) return undefined;
  const runs = lanes.filter((l) => l.owner.kind === 'delegate' && l.owner.parent === id && !l.done);
  return {
    activity: lane.activity,
    pending: [...lane.pending, ...runs.flatMap((r) => r.pending), ...extra],
    done: lane.done,
    delegating: runs.length > 0,
    // Blocked only when a call of an external session is in flight with no tab left (workspaces §4). An idle session
    // without a tab is not stuck: its next call opens a new tab. An empty chat lane is idle too.
    ...(lane.kind === 'mcp' && lane.awaitingTab && lane.firstTabAssigned && opts.callRunning ? { blocked: true } : {}),
  };
}

/** The session asks for a folder: the context line unfolds so the user can give one. */
export function waitsForFolder(facts: SessionFacts | undefined): boolean {
  return !!facts?.pending.some((p) => p.kind === 'folder');
}

/**
 * Whether a run of an external MCP session is in progress, so its rights may only be lowered: one of its
 * calls is in flight, it waits for the user, or the work it handed to another model has not ended.
 * (An external lane has no run lock of its own: the bridge records each call while it runs.)
 */
export function externalRunInProgress(records: readonly { status: string }[], facts: SessionFacts | undefined): boolean {
  if (records.some((r) => r.status === 'running')) return true;
  const status = facts ? sessionStatus(facts) : 'idle';
  return status !== 'idle' && status !== 'ended';
}

// ---- Cards on their own screen --------------------------------------------------------------

/**
 * A card may be answered only on the screen of the session it belongs to (workspaces §7.1). A card
 * with no lane belongs to no screen in particular and shows wherever cards show.
 * `screenOf` maps a card's lane to the session whose screen it is (a delegated run's to its requester).
 */
export function cardBelongsTo(card: Pick<BridgeCard, 'owner'>, screen: LaneId | undefined, screenOf: (lane: LaneId) => LaneId): boolean {
  const lane = card.owner.lane;
  if (lane === undefined) return true;
  return screen !== undefined && screenOf(lane) === screen;
}

// ---- The waiting strip ----------------------------------------------------------------------

export type WaitStatus = WaitKind;

export interface StripSource {
  lane: LaneId;
  name: string;
  color: LaneColor;
  facts: SessionFacts;
}

export interface StripItem {
  lane: LaneId;
  name: string;
  color: LaneColor;
  status: WaitStatus;
  /** How many things wait for the user in this session. */
  count: number;
}

/**
 * The other sessions that wait for the user (session-screen §2.5, workspaces §7): approvals first,
 * then help, folders, stuck sessions and delegated results; each group in the order the sessions
 * come. `held` are the delegated runs' ends not yet looked at. The session being shown is left out:
 * its own waits are cards on its screen.
 */
export function waitingStrip(sources: readonly StripSource[], current: LaneId | undefined, held: readonly WaitEntry[] = []): StripItem[] {
  const waits = allWaits(sources, held).filter((w) => w.lane !== current);
  const lanes = [...new Set(waits.map((w) => w.lane))];
  const items = lanes.flatMap((lane): StripItem[] => {
    const mine = waits.filter((w) => w.lane === lane);
    const status = mostUrgent(mine.map((w) => w.kind));
    const [first] = mine;
    return status && first ? [{ lane, name: first.name, color: first.color, status, count: mine.length }] : [];
  });
  return WAIT_URGENCY.flatMap((status) => items.filter((i) => i.status === status));
}

export interface StripSummary {
  /** The session the strip's button goes to. */
  head: StripItem;
  /** Waits beyond the one the label names. */
  more: number;
  /** "agy2 ① · 승인 대기 외 1건" */
  label: string;
}

export function stripSummary(items: readonly StripItem[]): StripSummary | undefined {
  const [head] = items;
  if (!head) return undefined;
  const more = items.reduce((n, i) => n + i.count, 0) - 1;
  const base = `${head.name} · ${waitKindLabel(head.status)}`;
  return { head, more, label: more > 0 ? t(`${base} 외 ${more}건`, `${base} and ${more} more`) : base };
}

// ---- The work-target row --------------------------------------------------------------------

export interface TabLike {
  title?: string;
  url?: string;
}

export interface WorkTargetItem {
  id: TabId;
  /** "T1": the name the session itself uses for the tab. */
  alias: string;
  title: string;
  /** "localhost:5173" */
  host: string;
}

export function hostOf(url: string | undefined): string {
  if (!url) return '';
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/** This session's tabs only, in the order the session has them. A tab the browser no longer knows is left out. */
export function workTargetItems(tabs: readonly TabId[], aliasOf: (tab: TabId) => string | undefined, info: ReadonlyMap<TabId, TabLike>): WorkTargetItem[] {
  return tabs.flatMap((id) => {
    const tab = info.get(id);
    if (!tab) return [];
    return [{ id, alias: aliasOf(id) ?? `#${id}`, title: tab.title ?? '', host: hostOf(tab.url) }];
  });
}

export interface WorkTargetSummary {
  /** What the row's button names: the tab the user is looking at when it is this session's, else the session's first. */
  current: WorkTargetItem | undefined;
  count: number;
}

export function workTargetSummary(items: readonly WorkTargetItem[], viewing: TabId | undefined): WorkTargetSummary {
  return { current: items.find((i) => i.id === viewing) ?? items[0], count: items.length };
}

// ---- "＋ 이 탭 넣기" --------------------------------------------------------------------------

/** A page the panel cannot put in a session: the extension's own pages and the browser's. */
export function isPuttableUrl(url: string | undefined): boolean {
  return !!url && /^(https?|file|ftp):/i.test(url);
}

export type AddTabPlan =
  | { kind: 'already' }
  | { kind: 'free' }
  | {
      kind: 'taken';
      owner: LaneId;
      /** The session that has the tab now: "Claude Code ①". */
      ownerName: string;
      status: SessionStatus;
      /** That session is working or waiting: taking the tab stops what it is doing. */
      stops: boolean;
    }
  | { kind: 'refused'; reason: 'no-session' | 'lent' };

const IDLE: readonly SessionStatus[] = ['idle', 'ended'];

/**
 * What putting `tab` into session `lane` would do. A tab nobody has goes in at once (after the
 * user's confirm); one another session has names that session and whether its run would stop. A
 * tab lent to a delegated run is not moved: the run gives it back when it ends.
 */
export function addTabPlan(lanes: readonly Lane[], ownerOf: (tab: TabId) => LaneId | undefined, lane: LaneId, tab: TabId): AddTabPlan {
  const target = lanes.find((l) => l.id === lane);
  if (!target || target.done) return { kind: 'refused', reason: 'no-session' };
  const owner = ownerOf(tab);
  if (owner === undefined) return { kind: 'free' };
  if (owner === lane) return { kind: 'already' };
  const from = lanes.find((l) => l.id === owner);
  if (from?.owner.kind === 'delegate') return { kind: 'refused', reason: 'lent' };
  const facts = sessionFacts(lanes, owner);
  const status = facts ? sessionStatus(facts) : 'idle';
  return { kind: 'taken', owner, ownerName: from?.name ?? owner, status, stops: !IDLE.includes(status) };
}

/** The sheet's sentences. `tabName` is how the user knows the tab ("Test Shop Login · localhost:3000"). */
export function addTabSheetText(plan: Extract<AddTabPlan, { kind: 'free' | 'taken' }>, sessionName: string, tabName: string): { title: string; body: string; confirm: string } {
  if (plan.kind === 'free') {
    return {
      title: t(`이 탭을 ${sessionName}에 넣을까요?`, `Put this tab in ${sessionName}?`),
      body: t(`${tabName}은 어느 세션도 쓰고 있지 않습니다. 넣으면 ${sessionName}이 이 탭에서 일합니다.`, `${tabName} is not in any session. ${sessionName} will work in it.`),
      confirm: t('넣기', 'Put it in'),
    };
  }
  const stop = plan.stops
    ? t(` ${plan.ownerName}이(가) ${statusLabel(plan.status)}이라 하던 작업이 중지됩니다.`, ` ${plan.ownerName} is busy (${statusLabel(plan.status)}); what it is doing will stop.`)
    : '';
  return {
    title: t(`${plan.ownerName}의 탭을 ${sessionName}으로 옮길까요?`, `Move ${plan.ownerName}'s tab to ${sessionName}?`),
    body: t(`${tabName}은 지금 ${plan.ownerName}의 탭입니다.${stop}`, `${tabName} belongs to ${plan.ownerName} now.${stop}`),
    confirm: t('옮기기', 'Move it'),
  };
}

// ---- Terminal sessions ----------------------------------------------------------------------

/**
 * The lane of a terminal session: the lane its first confirmed call came from. A session that has made no call has none yet.
 * `proven` is what the lane store learned when a call proved the session (it outlives the call records, which can be
 * cleared and are cut to the latest ones).
 */
export function laneOfTerminalSession(
  records: readonly { lane?: LaneId; sessionId?: string }[],
  sessionId: string | null | undefined,
  proven?: (session: string) => LaneId | undefined,
): LaneId | undefined {
  if (!sessionId) return undefined;
  return records.find((r) => r.sessionId === sessionId && r.lane)?.lane ?? proven?.(sessionId);
}

/** The helper session id a terminal lane belongs to, if any call proved it. */
export function terminalSessionOfLane(
  records: readonly { lane?: LaneId; sessionId?: string }[],
  lane: LaneId,
  proven?: (lane: LaneId) => string | undefined,
): string | undefined {
  return records.find((r) => r.lane === lane && r.sessionId)?.sessionId ?? proven?.(lane);
}
