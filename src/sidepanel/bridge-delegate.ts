/**
 * The panel's delegated runs (delegate-task §4): one run manager for the panel's life, its tabs
 * lent through the lane model (each run a lane of its own under the requester's lane), and its
 * approval cards and CAPTCHA notices shown like the MCP calls' own, on the run's lane and with
 * who asked and who works (`Claude Code → gemma (위임)`).
 */
import type { CaptchaNotice } from '../lib/agent/captcha-check';
import { hostOfUrl } from '../lib/agent/allow';
import { MAX_AGENT_TABS } from '../lib/browser/agent-tabs';
import { TabScope } from '../lib/browser/tabscope';
import { DelegateManager, type DelegateLease, type DelegateRecord, type DelegateTabs, type DelegateUser } from '../lib/delegate';
import { holdingRunLock } from '../lib/delegate/run-hold';
import type { Diagnosis } from '../lib/delegate/diagnose';
import { LaneScopeSync } from '../lib/bridge/lane-tabs';
import { loadIdentityHints } from '../lib/identity/store';
import { t } from '../lib/i18n';
import { LaneDelegateTabs, type LaneGrant, type LaneId, type LentTab, type TabId } from '../lib/lane';
import { createClient } from '../lib/providers';
import { syncServedModel } from '../lib/providers/served';
import { loadSettings } from '../lib/settings-store';
import { attention, bridgeAsk, waitForCard, ANSWER_WAIT_MS } from './bridge-ask';
import { watchLaneTabs } from './bridge-call-tabs';
import { laneReadClient, reserveAgentTab } from './bridge-lane';
import { captureShare, handOverCaptures } from './sessions/capture-share';
import { laneCard } from './bridge-pending';
import { laneStops } from './lane-stop';
import { tabHealth } from '../lib/browser/tab-health';
import { captchaAsker } from './captcha-ask';
import { freshCards, type CardKind, type CardKinds, type CardOwner, type CardQueue } from './card-queue';
import { identityAsker } from './identity-ask';
import type { AgentTabsController, TargetTab } from './hooks';
import type { PanelLanes } from './lanes';

export interface PanelDelegatesDeps {
  lanes: () => PanelLanes;
  target: () => TargetTab;
  agentTabs: () => AgentTabsController | undefined;
  /** The panel's one queue of waiting cards: a run's cards wait their turn with everyone else's. */
  cards: CardQueue;
  /** A parent's tab was lent to a run: what the parent's session kept about it goes. */
  onLent: (lent: LentTab) => void;
  /** A run's record changed. */
  onChange: () => void;
}

export interface PanelDelegates {
  manager: DelegateManager;
}

let noteSeq = 1;

/** The alias of the tab a run works in now ("T2"), not the lane's first tab; `fallback` when its scope is not known. */
export function currentTabAlias(scope: Pick<TabScope, 'alias' | 'current'> | undefined, fallback: () => string | undefined): string | undefined {
  return scope ? scope.alias(scope.current) : fallback();
}

/** The client name of a run's lane and cards: the model, marked as delegated work. */
const delegatedName = (model: string) => t(`${model} (위임)`, `${model} (delegated)`);

export function createPanelDelegates(deps: PanelDelegatesDeps): PanelDelegates {
  const store = deps.lanes().store;
  /** What ends each lease: its tab scope, its watch on the lane's tabs, its browser calls. */
  const leaseEnds = new WeakMap<DelegateLease, () => void>();
  const runEnds = new Map<string, () => void>();
  /** Each lease's tab setup, settled before its run starts. */
  const begun = new WeakMap<DelegateLease, Promise<void>>();
  /** The tab scope each run works in: the tab it works in now is the one its cards name. */
  const runScopes = new Map<string, TabScope>();
  let manager: DelegateManager;

  const openTab = async (): Promise<TabId> => {
    // The slot is taken before the tab is awaited: a start in another workspace cannot take the same last one.
    const slot = reserveAgentTab(deps.agentTabs()?.current());
    if (!slot.ok) throw new Error(slot.error);
    try {
      const windowId = deps.target().viewing?.windowId;
      const tab = await chrome.tabs.create({ url: 'about:blank', active: false, ...(windowId != null ? { windowId } : {}) });
      if (tab.id == null) throw new Error('Chrome did not open the tab.');
      deps.agentTabs()?.register(tab.id);
      return tab.id;
    } finally {
      slot.release();
    }
  };

  const makeLease = (grant: LaneGrant): DelegateLease => {
    const ctrl = new AbortController();
    const sync = new LaneScopeSync(store, grant.lane, grant.tabs);
    const scope: TabScope = new TabScope([...grant.tabs], grant.current, new Map(store.aliasNumbers(grant.lane)), {
      signal: ctrl.signal,
      closable: new Set<number>(),
      maxAgentTabs: MAX_AGENT_TABS,
      onChange: () => {
        if (sync.apply(scope)) return;
        deps.lanes().changed();
      },
      ownOpenerOnly: true,
      onAgentTabOpened: (tabId) => deps.agentTabs()?.register(tabId),
      onAgentTabClosed: (tabId) => deps.agentTabs()?.unregister(tabId),
      onTabUsed: (tabId) => deps.agentTabs()?.touch(tabId),
      onTabReplaced: (oldId, newId) => {
        store.tabReplaced(oldId, newId);
        deps.agentTabs()?.replace(oldId, newId);
      },
    });
    // The tab the run works in left its lane (the user took it, another lane has it): the run stops.
    const unwatch = watchLaneTabs({
      store,
      lane: grant.lane,
      scope,
      sync,
      onCurrentLost: () => {
        const owner = store.get(grant.lane)?.owner;
        if (owner?.kind === 'delegate') manager.stopByUser(owner.run);
      },
    });
    const laneNow = store.get(grant.lane);
    const lease: DelegateLease = { browser: scope.browser(), tabs: scope, ...(laneNow ? { workspace: { lane: grant.lane, name: laneNow.name } } : {}) };
    // The card's 중지 reaches the run through its lane.
    const unregisterStop = laneStops.register(grant.lane, () => {
      const owner = store.get(grant.lane)?.owner;
      if (owner?.kind === 'delegate') manager.stopByUser(owner.run);
    });
    // Awaited by tabs.lease before the run starts (as the chat and the MCP calls await it).
    begun.set(lease, scope.begin());
    leaseEnds.set(lease, () => {
      unwatch();
      unregisterStop();
      tabHealth.clearLane(grant.lane);
      scope.end();
      ctrl.abort();
    });
    return lease;
  };

  const endLease = (lease: DelegateLease) => {
    leaseEnds.get(lease)?.();
    leaseEnds.delete(lease);
  };

  const lanesTabs = new LaneDelegateTabs({
    store,
    // Each start names its own lane: the model label travels with the lease, so starts that overlap cannot swap names.
    clientName: (_run, _session, model) => delegatedName(model ?? '?'),
    openTab,
    makeLease,
    // The lane a run's owner names is the requesting session's lane itself (the run manager is keyed by lane).
    parentOf: (owner) => owner,
    onLent: deps.onLent,
    discardTab: async (tab) => {
      deps.agentTabs()?.unregister(tab);
      await chrome.tabs.remove(tab).catch(() => undefined);
    },
    endLease,
  });

  const laneTabs: DelegateTabs = {
    async lease(run, want) {
      const lease = await lanesTabs.lease(run, want);
      try {
        await begun.get(lease);
      } catch (e) {
        await lanesTabs.release(run);
        throw e;
      }
      if (lease.tabs) runScopes.set(run, lease.tabs);
      if (leaseEnds.has(lease)) runEnds.set(run, () => endLease(lease));
      deps.lanes().changed();
      return lease;
    },
    async release(run) {
      runEnds.get(run)?.();
      runEnds.delete(run);
      runScopes.delete(run);
      await lanesTabs.release(run);
      deps.lanes().changed();
    },
  };

  // Each run holds the run lock for its life: no whole-panel job starts beside it.
  const tabs = holdingRunLock(laneTabs);

  const recordOf = (run: string): DelegateRecord | undefined => manager.records().find((r) => r.run === run);
  /** "Claude Code → LM Studio · gemma (위임)": who asked and who works, on every card of the run. */
  const whoOf = (run: string) => {
    const r = recordOf(run);
    return r ? `${r.requester.client} → ${delegatedName(r.model.label)}` : delegatedName(run);
  };
  const laneOf = (run: string): LaneId | undefined => store.laneOfRun(run)?.id;
  /** "위임: LM Studio · gemma": whose card it is, on the card itself. */
  const ownerOf = (run: string): CardOwner => {
    const r = recordOf(run);
    const lane = laneOf(run);
    // A run whose lane is gone still belongs to the session that asked for it (a lane-less card would show on every screen).
    const screen = lane ?? r?.requester.session;
    return { label: t(`위임: ${r?.model.label ?? run}`, `Delegated: ${r?.model.label ?? run}`), ...(screen ? { lane: screen } : {}) };
  };
  /** The run's card, queued with every other, shown on the run's lane (its tab group turns red while it waits). */
  const card = <K extends CardKind>(run: string, kind: 'approval' | 'help', cardKind: K): ((p: CardKinds[K] | null) => void) => {
    const lane = laneOf(run);
    const owner = ownerOf(run);
    return freshCards<CardKinds[K]>(`${run}:${kind}`, (id) => {
      const show = deps.cards.slot(id, cardKind, owner);
      return lane ? laneCard(deps.lanes(), lane, kind, id, show) : show;
    });
  };
  const tabAlias = (run: string): string | undefined => {
    const lane = laneOf(run);
    return currentTabAlias(runScopes.get(run), () => {
      const tab = lane ? store.tabsOf(lane)[0] : undefined;
      return lane && tab != null ? store.aliasOf(lane, tab) : undefined;
    });
  };

  const user: DelegateUser = {
    ask: (run, q, signal) => {
      const who = whoOf(run);
      return bridgeAsk({
        what: q.what,
        kind: q.kind,
        client: who,
        ...(q.offer ? { offer: q.offer } : {}),
        ...(tabAlias(run) ? { tab: tabAlias(run) } : {}),
        ...(hostOfUrl(q.host) ?? q.host ? { site: hostOfUrl(q.host) ?? q.host } : {}),
        signal,
        show: card(run, 'approval', 'confirm'),
        notify: () => attention(`delegate-confirm-${noteSeq++}`, t(`${who}: 사이드 패널에서 허용하거나 거부하세요.`, `${who}: allow or deny it in the side panel.`)),
      });
    },
    help: (run, request, signal) => {
      const who = whoOf(run);
      const show = card(run, 'help', 'confirm');
      return waitForCard<import('../lib/agent/tools').UserActionResult>(signal, { resumed: false }, (done) => {
        show({
          what: request.message, kind: 'click', client: who, tab: tabAlias(run),
          help: { choices: request.choices, tabId: runScopes.get(run)?.current, resume: (note) => done({ resumed: true, note }) },
          answer: () => {
            const owner = recordOf(run)?.requester.session;
            if (owner) void manager.stop(owner, run);
            done({ resumed: false });
          },
        });
        const clear = attention('delegate-help-' + noteSeq++, t('위임 작업에 도움이 필요합니다.', 'A delegated task needs your help.'));
        return () => { show(null); clear(); };
      }, ANSWER_WAIT_MS + 1000);
    },
    captcha: (run, notice: CaptchaNotice) => {
      const who = whoOf(run);
      return captchaAsker(card(run, 'help', 'captcha'), who, (n) =>
        attention(`delegate-captcha-${noteSeq++}`, t(`${who}의 작업이 ${n.origin || '페이지'}의 보안 확인(CAPTCHA)에 막혔습니다. Palinurus 패널에서 확인해 주세요.`, `${who} is blocked by a CAPTCHA on ${n.origin || 'a page'}. See the Palinurus panel.`)),
      )(notice);
    },
    confirmIdentity: (run, req, signal) => {
      const who = whoOf(run);
      return identityAsker(signal, card(run, 'approval', 'identity'), who, () =>
        attention(`delegate-identity-${noteSeq++}`, t(`${who}가 본인정보를 입력하려고 합니다. 사이드 패널에서 확인하세요.`, `${who} wants to fill your identity details. Answer it in the side panel.`)),
      )(req);
    },
  };

  manager = new DelegateManager({
    settings: loadSettings,
    tabs,
    user,
    client: createClient,
    served: async (p) => (await syncServedModel(p)).provider,
    identity: loadIdentityHints,
    onChange: () => deps.onChange(),
    // The user's "새 캡처 공유" choice for the run, read when it ends (delegate-task §5).
    handOver: ({ run, requester, client }) => handOverCaptures(captureShare, run, client, laneReadClient(requester.session)),
  });

  return {
    manager,
  };
}

/**
 * What the panel's delegate section reads: the kept runs and, per run, the stuck diagnosis. Panel only:
 * the diagnosis holds the model's own words and is never handed to an MCP client.
 */
export interface DelegatePanelState {
  runs: readonly DelegateRecord[];
  diagnosisOf: (run: string) => Diagnosis | undefined;
  isDiagnosing: (run: string) => boolean;
  /** The user's own stop button. */
  stop: (run: string) => void;
}

export function delegatePanelState(runs: readonly DelegateRecord[], manager?: DelegateManager): DelegatePanelState {
  return {
    runs,
    diagnosisOf: (run) => manager?.diagnosisOf(run),
    isDiagnosing: (run) => manager?.isDiagnosing(run) === true,
    stop: (run) => void manager?.stopByUser(run),
  };
}
