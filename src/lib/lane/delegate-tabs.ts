/**
 * DelegateTabs over the lane model (workspaces §9). A delegated run is a lane of its own whose
 * parent is the requester's lane. A tab named "T1" is lent: it moves from the parent to the run's
 * lane. Without one, a new tab is opened through an injected opener. At the end the lent tab goes
 * back only if the parent is still alive and nobody has moved the tab since; otherwise it stays
 * where it is.
 */
import type { DelegateLease, DelegateTabs } from '../delegate/context';
import type { LaneStore, ReplaceEvent } from './store';
import type { LaneId, TabId } from './types';

/** What the injected lease builder gets: the run's lane and its tabs. */
export interface LaneGrant {
  readonly lane: LaneId;
  readonly current: TabId;
  readonly tabs: readonly TabId[];
}

/** A tab lent by a parent lane. */
export interface LentTab {
  readonly parent: LaneId;
  readonly tab: TabId;
}

export interface LaneDelegateTabsDeps {
  readonly store: LaneStore;
  /** The client name the run's lane shows ("gemma (위임)"); `model` is the label this very start was made for. */
  readonly clientName: (run: string, session: string, model?: string) => string;
  /** Opens an empty tab; the only place this class reaches the browser. */
  readonly openTab: () => Promise<TabId>;
  /** Builds the browser and tab scope for the run (Chrome-side, injected). */
  readonly makeLease: (grant: LaneGrant) => DelegateLease;
  /** The lane a requesting session works in. Default: the session's MCP lane. */
  readonly parentOf?: (session: string) => LaneId | undefined;
  /** A parent's tab was lent, so the caller can drop the parent's approvals and snapshots for it. */
  readonly onLent?: (lent: LentTab) => void;
  /** Lets go of a tab that was opened for a run that ended or was released first (default: leaves it open, unowned). */
  readonly discardTab?: (tab: TabId) => void | Promise<void>;
  /** Tears down a lease that was built but never handed out. Default: ends its tab scope. */
  readonly endLease?: (lease: DelegateLease) => void;
}

interface Loan extends LentTab {
  /** The id the tab had when it was lent; the parent's alias belongs to it. */
  readonly origin: TabId;
  /** The tab's ownership version right after it moved to the run's lane (or was replaced there). */
  readonly version: number;
}

interface Entry {
  readonly lane: LaneId;
  readonly loan?: Loan;
}

/** A lease under way; `release` sets `cancelled` so the lease stops where it can. */
interface Pending {
  cancelled: boolean;
}

export class LaneDelegateTabs implements DelegateTabs {
  private readonly entries = new Map<string, Entry>();
  private readonly pending = new Map<string, Pending>();
  private readonly stopListening: () => void;

  constructor(private readonly deps: LaneDelegateTabsDeps) {
    this.stopListening = deps.store.onTabReplaced((e) => this.follow(e));
  }

  /** Stops following tab replacements; call when the object is no longer used. */
  dispose(): void {
    this.stopListening();
  }

  async lease(run: string, want: { session: string; tab?: string; model?: string }): Promise<DelegateLease> {
    // Marked before any await: a second lease for the run is refused while this one is under way.
    if (this.entries.has(run) || this.pending.has(run)) throw new Error(`Run ${run} already has tabs.`);
    const token: Pending = { cancelled: false };
    this.pending.set(run, token);
    try {
      return await this.start(run, want, token);
    } finally {
      this.pending.delete(run);
    }
  }

  private async start(run: string, want: { session: string; tab?: string; model?: string }, token: Pending): Promise<DelegateLease> {
    const { store } = this.deps;
    const parent = (this.deps.parentOf ?? ((s: string) => store.laneOfSession(s)?.id))(want.session);
    if (!parent || !this.isLive(parent)) throw new Error('The requesting session has no live lane.');
    const lent = want.tab != null ? this.resolveLent(parent, want.tab) : undefined;
    const lane = store.open({ kind: 'delegate', run, parent, client: this.deps.clientName(run, want.session, want.model) });
    let loan: Loan | undefined;
    let lease: DelegateLease | undefined;
    try {
      let current: TabId;
      if (lent != null) {
        loan = this.lend(parent, lane.id, lent);
        current = lent;
      } else {
        current = await this.openNew(lane.id, parent, token);
      }
      lease = this.deps.makeLease({ lane: lane.id, current, tabs: store.tabsOf(lane.id) });
      if (loan) this.deps.onLent?.({ parent: loan.parent, tab: loan.tab });
      this.entries.set(run, { lane: lane.id, ...(loan ? { loan } : {}) });
      return lease;
    } catch (e) {
      if (lease) this.endLease(lease);
      if (loan) this.giveBack(lane.id, loan);
      store.end(lane.id);
      store.forget(lane.id);
      throw e;
    }
  }

  async release(run: string): Promise<void> {
    const starting = this.pending.get(run);
    if (starting) starting.cancelled = true;
    const entry = this.entries.get(run);
    if (!entry) return;
    this.entries.delete(run);
    const returned = entry.loan ? this.giveBack(entry.lane, entry.loan) : false;
    this.deps.store.end(entry.lane);
    if (entry.loan && !returned) this.deps.store.awaitTabIfEmpty(entry.loan.parent);
  }

  private isLive(lane: LaneId): boolean {
    const found = this.deps.store.get(lane);
    return found !== undefined && !found.done;
  }

  /** The run's lane does not exist yet when the alias is checked, so a bad alias leaves nothing behind. */
  private resolveLent(parent: LaneId, alias: string): TabId {
    const tab = this.deps.store.resolve(parent, alias);
    if (tab == null) throw new Error(`The requesting session has no tab ${alias}.`);
    return tab;
  }

  /** The run's lent tab got a new id: the loan follows it if the ownership was otherwise unchanged. */
  private follow(e: ReplaceEvent): void {
    for (const [run, entry] of this.entries) {
      const loan = entry.loan;
      if (!loan || entry.lane !== e.owner || loan.tab !== e.oldTab || loan.version !== e.previousVersion) continue;
      this.entries.set(run, { ...entry, loan: { ...loan, tab: e.newTab, version: e.version } });
    }
  }

  private endLease(lease: DelegateLease): void {
    try {
      (this.deps.endLease ?? ((l: DelegateLease) => l.tabs?.end()))(lease);
    } catch {
      // The lease is being abandoned; a scope that fails to end changes nothing more.
    }
  }

  private lend(parent: LaneId, lane: LaneId, tab: TabId): Loan {
    const moved = this.deps.store.move(tab, lane, { lent: true });
    if (!moved.ok) throw new Error('The run has no live lane.');
    return { parent, tab, origin: tab, version: moved.version };
  }

  /** Opens a tab and claims it, unless the run was released or the parent ended while it opened. */
  private async openNew(lane: LaneId, parent: LaneId, token: Pending): Promise<TabId> {
    const tab = await this.deps.openTab();
    const stale = token.cancelled ? 'The run was released before its tab was ready.' : !this.isLive(parent) ? 'The requesting session ended before the run could start.' : undefined;
    if (stale) {
      await this.discard(tab);
      throw new Error(stale);
    }
    const claim = this.deps.store.claim(lane, tab);
    if (!claim.ok) throw new Error('The new tab could not be given to the run.');
    return tab;
  }

  private async discard(tab: TabId): Promise<void> {
    try {
      await this.deps.discardTab?.(tab);
    } catch {
      // The tab stays open and unowned; there is nothing more to undo.
    }
  }

  /** The tab returns only if the run's lane still owns it unchanged and the parent lane lives. */
  private giveBack(lane: LaneId, loan: Loan): boolean {
    const { store } = this.deps;
    if (!this.isLive(loan.parent)) return false;
    const now = store.ownership(loan.tab);
    if (!now || now.lane !== lane || now.version !== loan.version) return false;
    if (loan.tab !== loan.origin) store.inheritAlias(loan.parent, loan.origin, loan.tab);
    return store.move(loan.tab, loan.parent, { lent: true }).ok;
  }
}
