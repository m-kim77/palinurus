import { useEffect, useRef, useState } from 'react';
import { statusText } from '../../../lib/autopilot/export';
import { progressOf } from '../../../lib/autopilot/runner';
import { loadItemLog } from '../../../lib/autopilot/store';
import type { AutopilotItem, AutopilotRun, ItemLog, ItemStatus } from '../../../lib/autopilot/types';
import { t } from '../../../lib/i18n';
import { blockEnter, useClickGuard } from '../ConfirmButtons';

export interface PendingConfirm {
  what: string;
  host?: string;
  answer: (allow: boolean) => void;
}

interface AutopilotRunViewProps {
  run: AutopilotRun;
  busy: boolean;
  /** Tool calls of the item in hand. */
  liveSteps: string[];
  pending: PendingConfirm | null;
  onStop: () => void;
  onResume: () => void;
  onRetryFailed: () => void;
  onRetrySelected: (ids: number[]) => void;
  onExportCsv: () => void;
  onCopyMarkdown: () => void;
  onDeleteLog: () => void;
  onDeleteAll: () => void;
  onNew: () => void;
  onViewRequests: (id: string) => void;
}

const PILL: Record<ItemStatus, string> = { waiting: 'plain', running: 'plain', done: 'ok', failed: 'bad', skipped: 'plain', 'needs-check': 'warn' };

const CONFIRM_NAME_CHARS = 80;

function ConfirmBar({ pending }: { pending: PendingConfirm }) {
  const armed = useClickGuard();
  const bar = useRef<HTMLDivElement>(null);
  // The name is written by the page: one line, and short enough that it cannot push the site out of view.
  const name = pending.what.replace(/\s+/g, ' ').trim();
  const what = name.length > CONFIRM_NAME_CHARS ? `${name.slice(0, CONFIRM_NAME_CHARS)}…` : name;
  useEffect(() => bar.current?.focus(), []);
  return (
    <div className="confirm-bar" data-testid="ap-confirm-bar" role="alertdialog" aria-label={t('위험한 동작 확인', 'Confirm a risky action')} tabIndex={-1} ref={bar}>
      <span className="confirm-text">
        {pending.host ? <small className="muted">{pending.host} · </small> : null}
        {t('AI가 누르려고 합니다', 'The AI is about to click')}: <b>{what}</b>
      </span>
      <div className="confirm-actions">
        <div className="confirm-main">
          <button className="ghost" data-testid="ap-confirm-deny" disabled={!armed} onClick={() => pending.answer(false)}>
            {t('거절', 'Deny')}
          </button>
          <button className="ghost allow" data-testid="ap-confirm-allow" disabled={!armed} onKeyDown={blockEnter} onClick={() => pending.answer(true)}>
            {t('이번만 허용', 'Allow once')}
          </button>
        </div>
      </div>
    </div>
  );
}

function ItemDetail({ run, item, onViewRequests }: { run: AutopilotRun; item: AutopilotItem; onViewRequests: (id: string) => void }) {
  const [log, setLog] = useState<ItemLog | null>(null);
  useEffect(() => {
    let live = true;
    if (!item.logged) return setLog(null);
    void loadItemLog(run.id, item.id).then(
      (l) => live && setLog(l),
      () => live && setLog(null),
    );
    return () => {
      live = false;
    };
  }, [run.id, item.id, item.logged, item.endedAt]);
  return (
    <div className="ap-detail" data-testid="ap-detail">
      {item.reason && item.status === 'done' && <p>{item.reason}</p>}
      {item.next && (
        <p className="muted">
          {t('다음에 시도할 방향', 'What to try next')}: {item.next}
        </p>
      )}
      {log ? (
        <>
          {!!log.steps.length && (
            <ol className="ap-steps mono">
              {log.steps.map((s, n) => (
                <li key={n}>{s}</li>
              ))}
            </ol>
          )}
          {log.endUrl && <p className="muted ell mono">{log.endUrl}</p>}
          {log.screenshot && <img className="ap-shot" src={log.screenshot} alt={t('항목이 끝났을 때의 화면', 'The page when the item ended')} />}
        </>
      ) : (
        <p className="muted">{t('작업 기록이 없습니다.', 'No work log.')}</p>
      )}
      {item.requestsId && (
        <button className="link" data-testid="ap-requests" onClick={() => onViewRequests(item.requestsId!)}>
          {t('이 항목의 요청 보기', 'View the requests of this item')}
        </button>
      )}
    </div>
  );
}

/** The "progress" and "results" screens: one table, with the controls that fit the state of the run. */
export function AutopilotRunView(props: AutopilotRunViewProps) {
  const { run, busy, liveSteps, pending } = props;
  const [open, setOpen] = useState<number | null>(null);
  const [picked, setPicked] = useState<number[]>([]);
  const [confirming, setConfirming] = useState<'log' | 'all' | null>(null);
  const p = progressOf(run);
  const current = run.items.find((i) => i.status === 'running');
  const waiting = run.items.some((i) => i.status === 'waiting');
  const toggle = (id: number) => setPicked((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));

  return (
    <div className="auto-view ap-run" data-testid="ap-run">
      <div className="ap-head">
        <div className="ap-count">
          <b className="num" data-testid="ap-progress">
            {p.finished} / {p.total}
          </b>
          <span className={`pill ${busy ? 'plain' : run.state === 'finished' ? 'ok' : 'warn'}`} data-testid="ap-state" data-state={busy ? 'running' : run.state}>
            {busy && <span className="spinner" />}
            {busy ? t('진행 중', 'Running') : run.state === 'finished' ? t('끝남', 'Finished') : t('멈춤', 'Paused')}
          </span>
        </div>
        <small className="muted">
          {t(`완료 ${p.done} · 실패 ${p.failed} · 확인 필요 ${p.needsCheck} · 건너뜀 ${p.skipped}`, `${p.done} done · ${p.failed} failed · ${p.needsCheck} need a look · ${p.skipped} skipped`)}
        </small>
        <p className="ap-goal ell" title={run.goal}>
          {run.goal}
        </p>
        {!busy && run.pauseReason && (
          <p className="status bad" data-testid="ap-pause-reason" role="status">
            {run.pauseReason}
          </p>
        )}
      </div>

      {pending && <ConfirmBar pending={pending} />}

      {busy && current && (
        <div className="ap-live" data-testid="ap-live">
          <b className="ell">{current.text}</b>
          <ol className="ap-steps mono" data-testid="ap-steps-live">
            {liveSteps.map((s, n) => (
              <li key={n}>{s}</li>
            ))}
          </ol>
        </div>
      )}

      <div className="row ap-actions">
        {busy ? (
          <button className="danger" data-testid="ap-stop" onClick={props.onStop}>
            {t('중지', 'Stop')}
          </button>
        ) : (
          <>
            {waiting && (
              <button data-testid="ap-resume" onClick={props.onResume}>
                {t(`${p.finished} / ${p.total} 에서 이어서`, `Continue from ${p.finished} / ${p.total}`)}
              </button>
            )}
            {p.failed > 0 && (
              <button className="ghost" data-testid="ap-retry-failed" onClick={props.onRetryFailed}>
                {t('실패한 것만 다시', 'Retry the failed ones')}
              </button>
            )}
            {picked.length > 0 && (
              <button
                className="ghost"
                data-testid="ap-retry-selected"
                onClick={() => {
                  props.onRetrySelected(picked);
                  setPicked([]);
                }}
              >
                {t(`고른 ${picked.length}개만 다시`, `Retry the ${picked.length} chosen`)}
              </button>
            )}
          </>
        )}
      </div>

      <ul className="ap-table" data-testid="ap-table">
        {run.items.map((item) => (
          <li key={item.id} data-testid="ap-row" data-status={item.status} className={open === item.id ? 'open' : ''}>
            <div className="ap-row">
              <input type="checkbox" checked={picked.includes(item.id)} disabled={busy} data-testid="ap-row-check" aria-label={t(`${item.text} 고르기`, `Choose ${item.text}`)} onChange={() => toggle(item.id)} />
              <button className="ap-row-main" aria-expanded={open === item.id} onClick={() => setOpen(open === item.id ? null : item.id)}>
                <span className={`pill ${PILL[item.status]}`}>{statusText(item.status)}</span>
                <span className="grow ell">{item.text}</span>
              </button>
            </div>
            {(run.columns.some((c) => item.values[c.name]) || (item.reason && item.status !== 'done')) && (
              <div className="ap-values">
                {run.columns
                  .filter((c) => item.values[c.name])
                  .map((c) => (
                    <span key={c.name} data-testid="ap-value">
                      <small className="muted">{c.name}</small> {item.values[c.name]}
                    </span>
                  ))}
                {item.reason && item.status !== 'done' && <span className="ap-reason">{item.reason}</span>}
              </div>
            )}
            {open === item.id && <ItemDetail run={run} item={item} onViewRequests={props.onViewRequests} />}
          </li>
        ))}
      </ul>

      {!busy && (
        <div className="auto-bar ap-bar">
          <div className="row">
            <button className="ghost" data-testid="ap-export-csv" onClick={props.onExportCsv}>
              {t('CSV 저장', 'Save CSV')}
            </button>
            <button className="ghost" data-testid="ap-copy-md" onClick={props.onCopyMarkdown}>
              {t('Markdown 복사', 'Copy Markdown')}
            </button>
            <span className="spacer" />
            <button className="ghost" data-testid="ap-new" onClick={props.onNew}>
              {t('새 작업', 'New job')}
            </button>
          </div>
          <div className="row">
            {confirming ? (
              <>
                <span className="hint small">{confirming === 'log' ? t('단계와 화면 기록을 지웁니다. 결과 표는 남습니다.', 'Removes the steps and screens. The result table stays.') : t('결과 표와 작업 기록을 모두 지웁니다.', 'Removes the result table and the work log.')}</span>
                <button
                  className="danger"
                  data-testid="ap-delete-confirm"
                  onClick={() => {
                    if (confirming === 'log') props.onDeleteLog();
                    else props.onDeleteAll();
                    setConfirming(null);
                  }}
                >
                  {t('지우기', 'Delete')}
                </button>
                <button className="ghost" onClick={() => setConfirming(null)}>
                  {t('취소', 'Cancel')}
                </button>
              </>
            ) : (
              <>
                <button className="link" data-testid="ap-delete-log" onClick={() => setConfirming('log')}>
                  {t('작업 기록만 지우기', 'Delete the work log only')}
                </button>
                <button className="link" data-testid="ap-delete-all" onClick={() => setConfirming('all')}>
                  {t('전부 지우기', 'Delete everything')}
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
