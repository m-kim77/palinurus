import type { FolderSource } from '../../lib/files/store';
import { t } from '../../lib/i18n';
import type { LaneId } from '../../lib/lane';
import { BridgeView } from '../components/Bridge';
import { DelegateRuns } from '../components/DelegateRuns';
import { captureShare } from './capture-share';
import { ProjectRow } from './ProjectRow';
import { externalRunInProgress } from './screen-model';
import type { SessionScreen } from './useSessionScreen';

/**
 * The screen of a session started outside the panel (session-screen §9). It shows what that session
 * did, the work it handed to other models (with the "새 캡처 공유" choice), and, above it (the host
 * shows the card bar), whatever waits for the user, which is answered on this screen only. The
 * project row is where the user gives the session folders: it starts with none (workspaces §3.5).
 */
export function ExternalSessionScreen({ screen, lane, folders }: { screen: SessionScreen; lane: LaneId; folders: readonly FolderSource[] }) {
  const { bridge } = screen;
  const records = bridge.recordsFor(lane);
  const running = externalRunInProgress(records, screen.externalRows.find((r) => r.lane === lane)?.facts);
  // A run belongs to the session that asked for it: its requester is the lane's id.
  const asked = (record: { requester: { session: string } }) => record.requester.session === lane;
  return (
    <div className="ss-external" data-testid="external-session" data-lane={lane}>
      <p className="small muted">{t('패널 밖에서 연결한 세션입니다. 허용은 이 화면의 카드에서 하고, 폴더는 아래에서 직접 줘야 보입니다.', 'A session connected from outside the panel. Approvals are given on this screen, and it sees a folder only when you give it one below.')}</p>
      <ProjectRow laneId={lane} running={running} connected={folders} external />
      <DelegateRuns delegates={bridge.delegates} only={asked} shareCaptures={captureShare} />
      <BridgeView bridge={{ ...bridge, records }} embedded canClear={false} />
    </div>
  );
}
