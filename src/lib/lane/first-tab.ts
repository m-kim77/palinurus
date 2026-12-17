/**
 * The first tab of a new lane (workspaces §3.1): the tab the user picked, else the one they are
 * viewing, else a new tab. A tab another lane uses is never taken, except that the first MCP
 * session may take over the tab of a chat lane that is idle.
 */
import type { LaneActivity, LaneId, LaneKind, TabId } from './types';

/** What the choice needs to know about a tab's current owner. */
export interface TabOwnerFacts {
  readonly lane: LaneId;
  readonly kind: LaneKind;
  readonly activity: LaneActivity;
}

export interface FirstTabInput {
  /** The requesting lane: a tab it already owns is simply its own, not "used by another session". */
  readonly lane?: LaneId;
  readonly picked?: TabId;
  readonly viewed?: TabId;
  readonly ownerOf: (tab: TabId) => TabOwnerFacts | undefined;
  /** The requester is the first MCP session: no other live MCP lane exists. */
  readonly firstMcp: boolean;
}

export type FirstTabChoice =
  | {
      readonly action: 'claim';
      readonly tab: TabId;
      readonly source: 'picked' | 'viewed';
      /** The idle chat lane the tab is taken over from. */
      readonly handover?: LaneId;
      readonly note?: string;
    }
  | { readonly action: 'new-tab'; readonly note?: string };

export const NOTE_NEW_TAB = 'The tab you picked is used by another session, so this session started in a new tab.';
export const NOTE_VIEWED_TAKEN = 'The tab being viewed is used by another session, so this session started in a new tab.';
export const NOTE_HANDOVER = 'Took over the tab from the chat, which was idle.';

type Candidate = { tab: TabId; source: 'picked' | 'viewed' };
type Verdict = { take: false } | { take: true; handover?: LaneId };

function candidates(input: FirstTabInput): Candidate[] {
  const list: Candidate[] = [];
  if (input.picked != null) list.push({ tab: input.picked, source: 'picked' });
  if (input.viewed != null && input.viewed !== input.picked) list.push({ tab: input.viewed, source: 'viewed' });
  return list;
}

function verdict(owner: TabOwnerFacts | undefined, input: FirstTabInput): Verdict {
  if (!owner || owner.lane === input.lane) return { take: true };
  if (input.firstMcp && owner.kind === 'chat' && owner.activity === 'idle') return { take: true, handover: owner.lane };
  return { take: false };
}

export function chooseFirstTab(input: FirstTabInput): FirstTabChoice {
  const refused = new Set<Candidate['source']>();
  for (const c of candidates(input)) {
    const v = verdict(input.ownerOf(c.tab), input);
    if (!v.take) {
      refused.add(c.source);
      continue;
    }
    if (v.handover) return { action: 'claim', ...c, handover: v.handover, note: NOTE_HANDOVER };
    return { action: 'claim', ...c };
  }
  // The note names the tab the user meant: the picked one if there was one, else the viewed one.
  if (refused.has('picked')) return { action: 'new-tab', note: NOTE_NEW_TAB };
  return refused.has('viewed') ? { action: 'new-tab', note: NOTE_VIEWED_TAKEN } : { action: 'new-tab' };
}
