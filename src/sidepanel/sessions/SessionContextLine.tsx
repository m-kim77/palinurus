import { useEffect, useState, type ReactNode } from 'react';
import { t } from '../../lib/i18n';
import type { LaneId } from '../../lib/lane';
import type { PanelLanes } from '../lanes';
import './sessions.css';

interface Props {
  lanes: PanelLanes;
  lane: LaneId;
  /** The project row. It stays mounted while the line is folded (it restores the lane's saved rights); it reports the project's name. */
  projectRow: (onProject: (name: string | undefined) => void) => ReactNode;
  /** The work-target row, shown only when the line is unfolded. Absent: the session has none to show here. */
  targetBar?: ReactNode;
  /** The user must act in the unfolded part (a folder is asked for): the line unfolds itself. */
  needsAction?: boolean;
  /** What the screen is, for a screen that carries no visible explanation of its own. */
  title?: string;
}

/**
 * One slim line under the session row: the project and how many tabs the session has. Unfolding it
 * shows the project row and the work-target row as they are, so every control stays reachable.
 */
export function SessionContextLine({ lanes, lane, projectRow, targetBar, needsAction = false, title }: Props) {
  const { store } = lanes;
  const [open, setOpen] = useState(false);
  const [project, setProject] = useState<string | undefined>();
  const [, bump] = useState(0);
  useEffect(() => {
    const again = () => bump((n) => n + 1);
    const offs = [store.onTabTaken(again), store.onTabLeft(again), store.onTabReplaced(again)];
    return () => offs.forEach((off) => off());
  }, [store]);
  useEffect(() => {
    if (needsAction) setOpen(true);
  }, [needsAction]);

  const tabs = store.tabsOf(lane).length;
  const summary = `${project ?? t('프로젝트 없음', 'No project')} · ${t(`탭 ${tabs}개`, tabs === 1 ? '1 tab' : `${tabs} tabs`)}`;
  return (
    <div className="ss-context" data-testid="session-context" title={title}>
      <button type="button" className="ss-context-line" data-testid="session-context-toggle" aria-label={open ? t('프로젝트와 탭 접기', 'Collapse project and tabs') : undefined} aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <span aria-hidden>{open ? '⌃' : '▸'}</span>
        <span className="ell" data-testid="session-context-summary">{summary}</span>
      </button>
      <div className="ss-context-body" data-testid="session-context-body" hidden={!open}>
        {projectRow(setProject)}
        {open && targetBar}
      </div>
    </div>
  );
}
