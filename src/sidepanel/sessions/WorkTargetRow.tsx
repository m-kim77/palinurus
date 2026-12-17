import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { t } from '../../lib/i18n';
import { addTabSheetText, workTargetSummary, type AddTabPlan, type WorkTargetItem } from './screen-model';
import './sessions.css';

export interface WorkTargetRowProps {
  /** This session's tabs, and only this session's. */
  items: readonly WorkTargetItem[];
  /** The tab the user is looking at (shown first when it is one of the items). */
  viewing: number | undefined;
  /** Only brings the tab to the front: the session's work target does not change. */
  onShow: (tab: number) => void;
  /** "＋ 이 탭 넣기": opens the confirm sheet. Undefined when the tab in front cannot be put in; `addHint` says why. */
  onAdd: (() => void) | undefined;
  addHint?: string;
}

/** The work-target row (session-screen §2.4): `■ T1 · localhost:5173  3개 ▾` and `＋ 이 탭 넣기`. */
export function WorkTargetRow({ items, viewing, onShow, onAdd, addHint }: WorkTargetRowProps) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const { current, count } = workTargetSummary(items, viewing);
  useEffect(() => {
    if (open) root.current?.querySelector<HTMLElement>('[role=menuitem]')?.focus();
  }, [open]);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
    }
  };
  const name = current ? `${current.alias}${current.host ? ` · ${current.host}` : ''}` : t('탭 없음', 'No tab');
  return (
    <div className="ss-target" data-testid="work-target" ref={root} onKeyDown={onKeyDown}>
      <button
        type="button"
        className="ss-target-main"
        data-testid="work-target-current"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={count === 0}
        title={t('이 세션의 탭 목록. 누르면 그 탭을 앞으로 가져옵니다', "This session's tabs. Choosing one only brings it to the front")}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="ss-target-name ell">{name}</span>
        <small className="muted">{t(`${count}개`, `${count}`)} ▾</small>
      </button>
      <button
        type="button"
        className="ss-target-add"
        data-testid="work-target-add"
        disabled={!onAdd}
        title={onAdd ? t('지금 보고 있는 탭을 이 세션에 넣기', 'Put the tab you are looking at into this session') : addHint}
        onClick={onAdd}
      >
        {t('＋ 이 탭 넣기', '＋ Put this tab in')}
      </button>
      {open && (
        <div className="ss-menu ss-target-menu" role="menu" aria-label={t('이 세션의 탭', "This session's tabs")} data-testid="work-target-list">
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              className="ss-item"
              data-testid={`work-target-item-${item.id}`}
              aria-current={item.id === current?.id || undefined}
              onClick={() => {
                setOpen(false);
                onShow(item.id);
              }}
            >
              <b>{item.alias}</b>
              <span className="ss-grow ell">{item.title || item.host}</span>
              {item.host && <span className="ss-sub">{item.host}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export interface MoveTabSheetProps {
  plan: Extract<AddTabPlan, { kind: 'free' | 'taken' }>;
  /** The session the tab would go to: "Codex ①". */
  sessionName: string;
  /** How the user knows the tab: "Test Shop Login · localhost:3000". */
  tabName: string;
  onConfirm: () => void;
  onCancel: () => void;
}

/** The confirm sheet of "＋ 이 탭 넣기": names the session that has the tab now and what would stop (workspaces §6.3). */
export function MoveTabSheet({ plan, sessionName, tabName, onConfirm, onCancel }: MoveTabSheetProps) {
  const text = addTabSheetText(plan, sessionName, tabName);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => cancel.current?.focus(), []);
  return (
    <div
      className="ss-sheet-back"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          onCancel();
        }
      }}
    >
      <div className="ss-sheet" role="dialog" aria-modal="true" aria-labelledby="move-tab-title" data-testid="move-tab-sheet" data-kind={plan.kind}>
        <h4 id="move-tab-title">{text.title}</h4>
        <p className="small" data-testid="move-tab-body">
          {text.body}
        </p>
        {plan.kind === 'taken' && (
          <p className="small" data-testid="move-tab-owner" data-stops={plan.stops}>
            {plan.ownerName}
            {plan.stops ? ` · ${t('실행 중지', 'its run stops')}` : ''}
          </p>
        )}
        <div className="row tight">
          <button type="button" className="ghost" ref={cancel} data-testid="move-tab-cancel" onClick={onCancel}>
            {t('취소', 'Cancel')}
          </button>
          <button type="button" className={plan.kind === 'taken' && plan.stops ? 'danger' : ''} data-testid="move-tab-confirm" onClick={onConfirm}>
            {text.confirm}
          </button>
        </div>
      </div>
    </div>
  );
}
