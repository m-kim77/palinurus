import { t } from '../../lib/i18n';
import { LANE_COLOR_CSS } from './model';
import { stripSummary, type StripItem } from './screen-model';
import './sessions.css';

export interface WaitingStripProps {
  items: readonly StripItem[];
  /** Switches the panel to that session. It is all the strip can do: an approval is given on the session's own screen (workspaces §7.1). */
  onGo: (lane: string) => void;
}

/** The other-session waiting strip (session-screen §2.5): `agy2 ① · 승인 대기 외 1건  이동 ›`. No allow or deny here. */
export function WaitingStrip({ items, onGo }: WaitingStripProps) {
  const summary = stripSummary(items);
  if (!summary) return null;
  const { head } = summary;
  return (
    <div className="ss-wait" data-testid="waiting-strip" role="status">
      <i className="ss-swatch" style={{ background: LANE_COLOR_CSS[head.color] }} aria-hidden="true" />
      <span className="ss-grow ell" data-testid="waiting-strip-label">
        {summary.label}
      </span>
      <button type="button" className="ghost ss-wait-go" data-testid="waiting-strip-go" data-lane={head.lane} onClick={() => onGo(head.lane)}>
        {t('이동', 'Go')} ›
      </button>
    </div>
  );
}
