import { useEffect, useState } from 'react';
import { t } from '../../lib/i18n';
import { slowLine, type TabSlowPending } from '../tab-slow-ask';

/** A background tab is slow, or needs the user. Nothing here acts on the page: 탭 보기 moves only when pressed, 상태 다시 확인 only re-reads. */
export function TabSlowCard({ pending }: { pending: TabSlowPending }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const { issue } = pending;
  const waiting = issue.kind === 'slow' || issue.kind === 'unconfirmed';
  return (
    <div className="confirm-bar" data-testid="bridge-tabslow-card" role="status">
      <span className="confirm-text" data-testid="bridge-tabslow-line">
        {slowLine(issue, now)}
      </span>
      {!waiting && issue.step && <small className="muted">{issue.step}</small>}
      <div className="row">
        <button data-testid="bridge-tabslow-view" onClick={pending.view}>
          {t('탭 보기', 'View tab')}
        </button>
        <button data-testid="bridge-tabslow-recheck" onClick={pending.recheck}>
          {t('상태 다시 확인', 'Recheck state')}
        </button>
        <button data-testid="bridge-tabslow-stop" onClick={pending.stop}>
          {t('중지', 'Stop')}
        </button>
      </div>
    </div>
  );
}
