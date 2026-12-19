import { useEffect, useRef, useState } from 'react';
import { t } from '../../lib/i18n';
import { waitKindLabel } from '../../lib/lane';
import { LANE_COLOR_CSS } from './model';
import { stripSummary, type StripItem } from './screen-model';
import './sessions.css';

export interface WaitingStripProps {
  items: readonly StripItem[];
  /** Switches the panel to that session. It is all the chip can do: an approval is given on the session's own screen (workspaces §7.1). */
  onGo: (lane: string) => void;
}

/** Waits the user must answer (or that stopped work) show red; a delegated run's end shows orange. */
const isUrgent = (status: StripItem['status']): boolean => status !== 'delegate-stuck' && status !== 'delegate-done';

/**
 * The other-session waiting indicator (session-screen §2.5): a small `● 2` chip in the top bar that
 * opens a list of the sessions that wait, each with `이동 ›`. No allow or deny here.
 */
export function WaitingStrip({ items, onGo }: WaitingStripProps) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const summary = stripSummary(items);
  const shown = !!summary;

  useEffect(() => {
    if (!open) return;
    const outside = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', outside);
    return () => document.removeEventListener('mousedown', outside);
  }, [open]);
  useEffect(() => {
    if (!shown) setOpen(false);
  }, [shown]);

  if (!summary) return null;
  const count = items.reduce((n, i) => n + i.count, 0);
  const urgent = items.some((i) => isUrgent(i.status));
  return (
    <div
      className="ss-wait-chip-wrap"
      ref={root}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && open) {
          e.stopPropagation();
          setOpen(false);
        }
      }}
    >
      <button
        type="button"
        className={`mcp-pill ss-wait-chip ${urgent ? 'urgent' : 'soft'}`}
        data-testid="waiting-chip"
        role="status"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={summary.label}
        title={summary.label}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="ss-wait-dot" aria-hidden="true" />
        {count}
      </button>
      {open && (
        <div className="ss-wait-pop" data-testid="waiting-popover" role="dialog" aria-label={t('기다리는 세션', 'Waiting sessions')}>
          {items.map((item) => (
            <div key={item.lane} className="ss-wait-row" data-testid="waiting-row">
              <i className="ss-swatch" style={{ background: LANE_COLOR_CSS[item.color] }} aria-hidden="true" />
              <span className="ss-grow ell" data-testid="waiting-strip-label">
                {item.name} · {waitKindLabel(item.status)}
                {item.count > 1 ? ` ×${item.count}` : ''}
              </span>
              <button
                type="button"
                className="ghost ss-wait-go"
                data-testid="waiting-strip-go"
                data-lane={item.lane}
                onClick={() => {
                  setOpen(false);
                  onGo(item.lane);
                }}
              >
                {t('이동', 'Go')} ›
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
