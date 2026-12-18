import { useEffect, useRef, type KeyboardEvent } from 'react';
import { t } from '../../lib/i18n';
import { LANE_COLOR_CSS, needsUser, type SessionFacts } from './model';
import type { SessionTabItem } from './SessionTabs';
import './sessions.css';

/** A saved direct chat in the ▾ list (session-screen §7); `open`: a tab has it open now. */
export interface RecentChat {
  id: string;
  title: string;
  updatedAt: number;
  open: boolean;
}

export interface AllSessionsMenuProps {
  /** Already ordered: sessions that wait for the user come first. */
  tabs: readonly (SessionTabItem & { facts: SessionFacts })[];
  activeId: string | undefined;
  onSelect: (id: string) => void;
  /** Opens Settings at "시작할 AI". Left out: the row is not shown. */
  onOpenStartSetting?: () => void;
  /** The recent direct chats; left out: the section is not shown. Choosing one goes to its tab when open, else reopens the record. */
  recent?: readonly RecentChat[];
  onOpenRecent?: (id: string) => void;
  onClose: () => void;
}

/** The ▾ list: every session, those waiting for the user first. Choosing one only changes what the panel shows. */
export function AllSessionsMenu({ tabs, activeId, onSelect, onOpenStartSetting, recent, onOpenRecent, onClose }: AllSessionsMenuProps) {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    root.current?.querySelector<HTMLElement>('[role=menuitem]')?.focus();
  }, []);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape' || e.key === 'Tab') {
      if (e.key === 'Escape') e.preventDefault();
      onClose();
      return;
    }
    const items = [...(root.current?.querySelectorAll<HTMLElement>('[role=menuitem]') ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next = e.key === 'ArrowDown' ? (at + 1) % items.length : e.key === 'ArrowUp' ? (at - 1 + items.length) % items.length : -1;
    if (next < 0 || items.length === 0) return;
    e.preventDefault();
    items[next]?.focus();
  };
  return (
    <div className="ss-menu" role="menu" aria-label={t('전체 세션', 'All sessions')} ref={root} onKeyDown={onKeyDown} data-testid="all-sessions-menu">
      {tabs.length === 0 && <p className="ss-note">{t('열린 세션이 없습니다.', 'No session is open.')}</p>}
      {tabs.map((tab) => (
        <button key={tab.id} type="button" role="menuitem" className="ss-item" data-testid={`all-session-${tab.id}`} aria-current={tab.id === activeId || undefined} onClick={() => { onSelect(tab.id); onClose(); }}>
          <i className="ss-swatch" style={{ background: LANE_COLOR_CSS[tab.color] }} aria-hidden="true" />
          <span className="ss-grow">{tab.name}</span>
          <span className={needsUser(tab.facts) ? 'ss-reason' : 'ss-sub'}>{tab.status}</span>
        </button>
      ))}
      {recent && onOpenRecent && (
        <>
          <div className="ss-sep" role="separator" />
          <div className="ss-label" id="ss-recent-label">{t('최근 대화', 'Recent chats')}</div>
          <div className="ss-recent" role="group" aria-labelledby="ss-recent-label" data-testid="recent-chats">
            {recent.length === 0 && <p className="ss-note">{t('저장된 대화가 없습니다.', 'No saved chats yet.')}</p>}
            {recent.map((r) => (
              <button key={r.id} type="button" role="menuitem" className="ss-item" data-testid={`recent-chat-${r.id}`} data-open={r.open || undefined} title={r.title} onClick={() => { onOpenRecent(r.id); onClose(); }}>
                <span className="ss-grow ss-clip">{r.title}</span>
                <span className="ss-sub">{r.open ? t('열림', 'open') : new Date(r.updatedAt).toLocaleDateString()}</span>
              </button>
            ))}
          </div>
        </>
      )}
      {onOpenStartSetting && (
        <>
          <div className="ss-sep" role="separator" />
          <button type="button" role="menuitem" className="ss-item" data-testid="all-sessions-start-setting" onClick={() => { onOpenStartSetting(); onClose(); }}>
            <span className="ss-grow">{t('시작할 AI 설정', 'Set the AI to start with')}</span>
          </button>
        </>
      )}
    </div>
  );
}
