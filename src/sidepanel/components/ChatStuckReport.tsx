import { useState } from 'react';
import type { Report } from '../../lib/delegate/report';
import { t } from '../../lib/i18n';
import { StuckReport } from './StuckReport';

/** The stuck report of a chat run, as the chat keeps it: absent `report` means the one question is still being asked. */
export interface StuckState {
  /** The id of the chat item the button sits under (the last one when the run ended). */
  afterId: number;
  report?: Report;
}

/**
 * The report button under the answer of a chat run that got stuck (delegate-task §4.8). While the one
 * question goes on it says so; when it is answered the button opens the report the user reads before
 * anything leaves the panel. The panel sends nothing.
 */
export function ChatStuckReport({ stuck }: { stuck: StuckState }) {
  const [open, setOpen] = useState(false);
  if (!stuck.report) {
    return (
      <div className="stuck-report">
        <button className="ghost" data-testid="delegate-report-button" data-state="diagnosing" disabled>
          {t('막힌 이유를 묻는 중…', 'Asking why it got stuck…')}
        </button>
      </div>
    );
  }
  return (
    <div className="stuck-report" data-testid="chat-stuck-report">
      <button className="ghost" data-testid="delegate-report-button" data-state="ready" onClick={() => setOpen(!open)}>
        {t('오류 보고', 'Report the problem')}
      </button>
      {open && <StuckReport report={stuck.report} />}
    </div>
  );
}
