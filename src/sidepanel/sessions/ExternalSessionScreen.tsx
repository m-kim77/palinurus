import { t } from '../../lib/i18n';
import type { LaneId } from '../../lib/lane';
import { BridgeView } from '../components/Bridge';
import { DelegateRuns } from '../components/DelegateRuns';
import { captureShare } from './capture-share';
import type { SessionScreen } from './useSessionScreen';

/**
 * The screen of a session started outside the panel (session-screen §9): view-only. It shows what
 * that session did, the work it handed to other models (with the "새 캡처 공유" choice), and, above
 * it (the host shows the card bar), whatever waits for the user, which is answered on this screen only.
 */
export function ExternalSessionScreen({ screen, lane }: { screen: SessionScreen; lane: LaneId }) {
  const { bridge } = screen;
  // A run belongs to the session that asked for it: its requester is the lane's id.
  const asked = (record: { requester: { session: string } }) => record.requester.session === lane;
  return (
    <div className="ss-external" data-testid="external-session" data-lane={lane}>
      <p className="small muted">{t('패널 밖에서 연결한 세션입니다. 여기서는 보기만 하고, 허용은 이 화면의 카드에서 합니다.', 'A session connected from outside the panel. View only here; approvals are given on this screen.')}</p>
      <DelegateRuns delegates={bridge.delegates} only={asked} shareCaptures={captureShare} />
      <BridgeView bridge={{ ...bridge, records: bridge.recordsFor(lane) }} embedded canClear={false} />
    </div>
  );
}
