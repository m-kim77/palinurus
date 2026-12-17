import { useEffect, useState } from 'react';
import { getVaultStatus } from '../../lib/vault/store';
import { noteOwnSwitch } from '../../lib/browser/own-switches';
import { t } from '../../lib/i18n';
import type { LaneId } from '../../lib/lane';
import type { PanelLanes } from '../lanes';
import { useTabInfo, useViewedTab } from '../tab-info';
import { addTabPlan, hostOf, isPuttableUrl, workTargetItems } from './screen-model';
import { MoveTabSheet, WorkTargetRow } from './WorkTargetRow';

/** Brings the tab to the front (the tab's window too). The session's tabs do not change. */
async function showTab(tab: number): Promise<void> {
  await noteOwnSwitch(tab);
  const found = await chrome.tabs.update(tab, { active: true }).catch(() => undefined);
  if (found?.windowId != null) await chrome.windows.update(found.windowId, { focused: true }).catch(() => undefined);
}

/**
 * The work-target row of session `lane`, with the confirm sheet of "＋ 이 탭 넣기". It lists the
 * session's own tabs, whoever else shares its project; a tab another session has is moved only
 * after the sheet names that session and the run that would stop (workspaces §6.3).
 */
export function WorkTargetBar({ lanes, lane }: { lanes: PanelLanes; lane: LaneId }) {
  const { store, changed } = lanes;
  // The lane's tabs change when another lane takes one, or the lane gets one; the panel's lists do not always follow.
  const [, bump] = useState(0);
  useEffect(() => {
    const again = () => bump((n) => n + 1);
    const offs = [store.onTabTaken(again), store.onTabLeft(again), store.onTabReplaced(again)];
    return () => offs.forEach((off) => off());
  }, [store]);

  // The vault's own state, only for the hint: the lock here narrows it and never opens it.
  const [vaultClosed, setVaultClosed] = useState(false);
  useEffect(() => {
    let live = true;
    void getVaultStatus().then((s) => live && setVaultClosed(s !== 'unlocked'), () => undefined);
    return () => {
      live = false;
    };
  }, []);

  const ids = store.tabsOf(lane);
  const info = useTabInfo(ids);
  const viewed = useViewedTab();
  const [sheetFor, setSheetFor] = useState<number | undefined>();

  const items = workTargetItems(ids, (tab) => store.aliasOf(lane, tab), info);
  const sessionName = store.get(lane)?.name ?? '';
  const planFor = (tab: number) => addTabPlan(store.list({ live: true }), (id) => store.ownerOf(id), lane, tab);
  // The ＋ button is for the tab in front; the sheet keeps the tab it was opened for, even if the user looks elsewhere meanwhile.
  const frontPlan = viewed?.id != null && isPuttableUrl(viewed.url) ? planFor(viewed.id) : undefined;
  const canAdd = frontPlan?.kind === 'free' || frontPlan?.kind === 'taken';
  const addHint = !viewed || !isPuttableUrl(viewed.url)
    ? t('넣을 수 있는 웹 페이지가 앞에 없습니다', 'There is no web page in front to put in')
    : frontPlan?.kind === 'already'
      ? t('앞에 있는 탭은 이미 이 세션의 탭입니다', 'The tab in front is already in this session')
      : t('위임 작업이 쓰는 탭은 옮길 수 없습니다', 'A tab a delegated run is using cannot be moved');
  const sheetPlan = sheetFor === undefined ? undefined : planFor(sheetFor);
  const sheetTab = sheetFor === viewed?.id ? viewed : undefined;

  const confirm = () => {
    if (sheetFor === undefined) return;
    if (store.move(sheetFor, lane).ok) changed();
    setSheetFor(undefined);
  };

  return (
    <>
      <WorkTargetRow
        items={items}
        viewing={viewed?.id}
        onShow={(tab) => void showTab(tab)}
        onAdd={canAdd && viewed?.id != null ? () => setSheetFor(viewed.id) : undefined}
        addHint={addHint}
        savedInfo={{
          locked: store.savedInfoLocked(lane),
          vaultClosed,
          onToggle: () => {
            if (store.setSavedInfoLocked(lane, !store.savedInfoLocked(lane))) {
              bump((n) => n + 1);
              changed();
            }
          },
        }}
      />
      {sheetPlan && (sheetPlan.kind === 'free' || sheetPlan.kind === 'taken') && (
        <MoveTabSheet
          plan={sheetPlan}
          sessionName={sessionName}
          tabName={[sheetTab?.title, hostOf(sheetTab?.url)].filter(Boolean).join(' · ') || t('이 탭', 'This tab')}
          onConfirm={confirm}
          onCancel={() => setSheetFor(undefined)}
        />
      )}
    </>
  );
}
