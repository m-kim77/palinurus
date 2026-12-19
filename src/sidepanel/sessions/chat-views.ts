/**
 * The panel's conversation tabs (views; session-screen §2, workspaces §3.1): which views there are,
 * which one is shown, and what each mounted view publishes for the rest of the panel (its lane,
 * its lane-backed target and its chat). Each view's hooks live in its own component
 * (ChatSessionHost); the panel reads them from here. It re-renders only when something it shows
 * changed (see summary), so a view publishing on every render cannot loop.
 */
import { useMemo, useRef, useSyncExternalStore } from 'react';
import { FIRST_VIEW, nextViewId } from '../../lib/chat-session';
import type { ChatLane } from '../chat-lane-tabs';
import type { ChatState } from '../components/useChat';
import type { TargetTab } from '../hooks';

export interface ChatViewHandle {
  readonly view: string;
  readonly lane: ChatLane;
  readonly target: TargetTab;
  readonly chat: ChatState;
}

/** What of a view the panel shows outside it; a change of any of these re-renders the panel. */
function summary(h: ChatViewHandle): string {
  const tab = (x: chrome.tabs.Tab | null | undefined) => (x ? [x.id, x.url, x.title, x.windowId] : null);
  const { target: t, chat: c } = h;
  return JSON.stringify([
    h.lane.id,
    // The lane's name follows the model: the switcher and the view's tab group show it.
    h.lane.store.get(h.lane.id)?.name,
    tab(t.tab),
    tab(t.viewing),
    t.scope.map(tab),
    t.scopeIds,
    t.scopeBy,
    t.lockLost,
    c.running,
    c.pending ? [c.pending.kind, c.pending.what, c.pending.offerRule] : null,
  ]);
}

export class ChatViews {
  private ids: string[] = [FIRST_VIEW];
  private shownId = FIRST_VIEW;
  /** The highest view number handed out while the panel lives: a closed view's id is not reused. */
  private highest = 1;
  private readonly handles = new Map<string, ChatViewHandle>();
  private readonly summaries = new Map<string, string>();
  private readonly listeners = new Set<() => void>();
  private version = 0;

  readonly subscribe = (f: () => void) => {
    this.listeners.add(f);
    return () => void this.listeners.delete(f);
  };
  readonly getVersion = () => this.version;

  /** The views, in order. The first one is the panel's own chat group (the 🤖 Pilot group). */
  list(): readonly string[] {
    return this.ids;
  }

  get shown(): string {
    return this.shownId;
  }

  show(view: string): void {
    if (!this.ids.includes(view) || this.shownId === view) return;
    this.shownId = view;
    this.bump();
  }

  /**
   * The id for a view about to be added, reserved at once: a second call before `add` gets another
   * id (two quick clicks on ＋ make two views, and an id given out is not given again).
   */
  nextId(): string {
    const id = nextViewId(this.ids, this.highest);
    this.highest = Number(id.slice(1));
    return id;
  }

  /** Adds view `id` (from nextId) at the end; it is not shown until `show`. */
  add(id: string): void {
    if (this.ids.includes(id)) return;
    this.highest = Math.max(this.highest, Number(id.slice(1)));
    this.ids = [...this.ids, id];
    this.bump();
  }

  /** Puts back views a panel had before it was reopened (the first one is always there). */
  restore(views: readonly string[]): void {
    const extra = views.filter((v) => !this.ids.includes(v));
    if (!extra.length) return;
    this.ids = [...this.ids, ...extra];
    this.highest = Math.max(this.highest, ...this.ids.map((v) => Number(v.slice(1))));
    this.bump();
  }

  /** Takes a view out of the list; the first one stays (it comes back after a reopen anyway). Shows its neighbour when it was shown. */
  remove(view: string): boolean {
    const at = this.ids.indexOf(view);
    if (at < 0 || view === FIRST_VIEW) return false;
    this.ids = this.ids.filter((v) => v !== view);
    if (this.shownId === view) this.shownId = this.ids[Math.min(at, this.ids.length - 1)];
    this.handles.delete(view);
    this.summaries.delete(view);
    this.bump();
    return true;
  }

  /** A mounted view's latest hooks; the panel re-renders only when its summary changed. */
  publish(handle: ChatViewHandle): void {
    if (!this.ids.includes(handle.view)) return;
    this.handles.set(handle.view, handle);
    const s = summary(handle);
    if (this.summaries.get(handle.view) === s) return;
    this.summaries.set(handle.view, s);
    this.bump();
  }

  get(view: string): ChatViewHandle | undefined {
    return this.handles.get(view);
  }

  /** The shown view's hooks, once it has published. */
  active(): ChatViewHandle | undefined {
    return this.handles.get(this.shownId);
  }

  /** The view that has this saved chat open, if one does (a recent conversation is not opened twice). */
  viewOfSession(sessionId: string): string | undefined {
    return this.ids.find((v) => this.handles.get(v)?.chat.currentSessionId === sessionId);
  }

  /** The first view's hooks: its tabs are the panel's own chat group. */
  primary(): ChatViewHandle | undefined {
    return this.handles.get(this.ids[0]);
  }

  /** Every mounted view's hooks, in order. */
  all(): ChatViewHandle[] {
    return this.ids.map((v) => this.handles.get(v)).filter((h): h is ChatViewHandle => !!h);
  }

  private bump(): void {
    this.version += 1;
    for (const f of [...this.listeners]) f();
  }
}

/** The panel's views for its lifetime; the caller re-renders when they change. */
export function useChatViews(): ChatViews {
  const views = useRef<ChatViews | null>(null);
  views.current ??= new ChatViews();
  useSyncExternalStore(views.current.subscribe, views.current.getVersion);
  return views.current;
}

/** A target with no tabs that takes none: what stands for a view's target until it has published. */
const NO_TARGET: TargetTab = {
  tab: null,
  viewing: null,
  scope: [],
  scopeIds: [],
  scopeBy: 'user',
  setScope: (ids) => [...ids],
  currentIds: () => [],
  dropFromScope: () => undefined,
  pickTab: () => false,
  takePicks: () => [],
  lockLost: false,
};

/**
 * A TargetTab that is always the one `get` returns now: every field is read when it is used, so a
 * holder that keeps it (the bridge, the tab groups) acts on the view's latest target, never on an
 * older render's.
 */
export function liveTarget(get: () => TargetTab | undefined): TargetTab {
  const now = () => get() ?? NO_TARGET;
  return {
    get tab() {
      return now().tab;
    },
    get viewing() {
      return now().viewing;
    },
    get scope() {
      return now().scope;
    },
    get scopeIds() {
      return now().scopeIds;
    },
    get scopeBy() {
      return now().scopeBy;
    },
    get lockLost() {
      return now().lockLost;
    },
    setScope: (ids: number[], by?: 'user' | 'chat') => now().setScope(ids, by),
    currentIds: () => now().currentIds(),
    dropFromScope: (ids: readonly number[]) => now().dropFromScope(ids),
    pickTab: (id: number) => now().pickTab(id),
    takePicks: () => now().takePicks(),
  };
}

/** The shown view's live target and the first view's, for the parts of the panel outside the views. */
export function useViewTargets(views: ChatViews): { shown: TargetTab; first: TargetTab } {
  return useMemo(() => ({ shown: liveTarget(() => views.active()?.target), first: liveTarget(() => views.primary()?.target) }), [views]);
}
