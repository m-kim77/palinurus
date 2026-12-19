import { useEffect, useRef, type CSSProperties, type KeyboardEvent } from 'react';
import { t } from '../../lib/i18n';
import type { LaneColor } from '../../lib/lane';
import { LANE_COLOR_CSS, type SessionDot } from './model';
import './sessions.css';
import './session-tabs.css';

export interface SessionTabItem {
  id: string;
  /** "Codex ①": the lane's name. */
  name: string;
  color: LaneColor;
  dot: SessionDot;
  /** The status in words ("승인 대기"); read by screen readers and shown on hover, since a dot alone is not enough. */
  status?: string;
  /** A session started outside the panel: gets the 외부 mark. */
  external?: boolean;
  /** Shows a ✕ (needs `onClose` too). */
  closable?: boolean;
  /** The ✕ is shown but cannot be used now; `closeTitle` says why. */
  closeDisabled?: boolean;
  closeTitle?: string;
}

export interface SessionTabsProps {
  tabs: readonly SessionTabItem[];
  activeId: string | undefined;
  /** Only the screen changes; nothing here starts or stops a session. */
  onSelect: (id: string) => void;
  /** Closes (hides) a session's tab; only closable tabs get a ✕ and the Delete key. */
  onClose?: (id: string) => void;
  onAdd: () => void;
  /** Opens the full list (▾). */
  onShowAll: () => void;
  /** The ＋ or ▾ menu is open (for aria-expanded). */
  addOpen?: boolean;
  allOpen?: boolean;
  /** Id of the element the selected tab controls. */
  panelId?: string;
  /** No ＋: the row cannot add a session now. */
  hideAdd?: boolean;
}

const DOT_CLASS: Record<Exclude<SessionDot, 'none'>, string> = { green: 'idle', orange: 'busy', red: 'wait' };

/** The session tab row (session-screen §2): `■ name ●` per session, then ＋ and ▾ fixed on the right. */
export function SessionTabs({ tabs, activeId, onSelect, onClose, onAdd, onShowAll, addOpen, allOpen, panelId, hideAdd }: SessionTabsProps) {
  const refs = useRef(new Map<string, HTMLButtonElement>());
  const hasActive = tabs.some((tab) => tab.id === activeId);

  useEffect(() => {
    // The whole cell (the tab and its ✕) comes into view, not only the tab.
    if (activeId) refs.current.get(activeId)?.parentElement?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [activeId]);

  const move = (from: number, to: number) => {
    const target = tabs[(to + tabs.length) % tabs.length];
    if (!target || tabs[from]?.id === target.id) return;
    refs.current.get(target.id)?.focus();
    onSelect(target.id);
  };

  const canClose = (tab?: SessionTabItem) => !!onClose && !!tab?.closable && !tab.closeDisabled;

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (e.key === 'ArrowRight') move(index, index + 1);
    else if (e.key === 'ArrowLeft') move(index, index - 1);
    else if (e.key === 'Home') move(index, 0);
    else if (e.key === 'End') move(index, tabs.length - 1);
    else if ((e.key === 'Delete' || e.key === 'Backspace') && canClose(tabs[index])) onClose?.(tabs[index]!.id);
    else return;
    e.preventDefault();
  };

  return (
    <div className="ss-strip" data-testid="session-tabs">
      <div className="ss-tabs" role="tablist" aria-label={t('세션', 'Sessions')}>
        {tabs.map((tab, index) => {
          const selected = tab.id === activeId;
          const status = tab.status ?? '';
          const label = [tab.name, tab.external ? t('외부', 'External') : '', status].filter(Boolean).join(' · ');
          const closeLabel = t(`${tab.name} 닫기`, `Close ${tab.name}`);
          return (
            <div key={tab.id} className={`ss-tab-cell${selected ? ' on' : ''}`} style={{ '--ss-lane': LANE_COLOR_CSS[tab.color] } as CSSProperties} data-testid={`session-tab-cell-${tab.id}`}>
              <button
                ref={(el) => void (el ? refs.current.set(tab.id, el) : refs.current.delete(tab.id))}
                type="button"
                role="tab"
                id={`session-tab-${tab.id}`}
                className={`ss-tab${selected ? ' on' : ''}`}
                aria-selected={selected}
                aria-controls={selected ? panelId : undefined}
                aria-label={label}
                title={label}
                tabIndex={selected || (!hasActive && index === 0) ? 0 : -1}
                data-testid={`session-tab-${tab.id}`}
                onClick={() => onSelect(tab.id)}
                onKeyDown={(e) => onKeyDown(e, index)}
              >
                <i className="ss-swatch" style={{ background: LANE_COLOR_CSS[tab.color] }} aria-hidden="true" />
                <span className="ss-name">{tab.name}</span>
                {tab.external && (
                  <small className="ss-ext" aria-hidden="true">
                    {t('외부', 'ext')}
                  </small>
                )}
                {tab.dot !== 'none' && <span className={`ss-dot ${DOT_CLASS[tab.dot]}`} data-dot={tab.dot} aria-hidden="true" />}
              </button>
              {onClose && tab.closable && (
                <button
                  type="button"
                  className="ss-tab-x"
                  tabIndex={-1}
                  aria-label={closeLabel}
                  title={tab.closeTitle ?? closeLabel}
                  disabled={tab.closeDisabled}
                  data-testid={`session-tab-close-${tab.id}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onClose(tab.id);
                  }}
                >
                  ✕
                </button>
              )}
            </div>
          );
        })}
      </div>
      <div className="ss-tools">
        {!hideAdd && (
          <button type="button" className="ss-tool" aria-label={t('세션 추가', 'New session')} title={t('세션 추가', 'New session')} aria-haspopup="menu" aria-expanded={!!addOpen} data-testid="session-add" onClick={onAdd}>
            ＋
          </button>
        )}
        <button type="button" className="ss-tool" aria-label={t('전체 세션', 'All sessions')} title={t('전체 세션', 'All sessions')} aria-haspopup="menu" aria-expanded={!!allOpen} data-testid="session-all" onClick={onShowAll}>
          ▾
        </button>
      </div>
    </div>
  );
}
