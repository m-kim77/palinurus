import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { t } from '../../lib/i18n';
import type { LimitWindow, ProtectionStatus, SessionRights } from '../../lib/native/protocol';
import type { BridgeRecord } from '../bridge';
import { HELPER_KEYS } from '../terminal-keys';
import { LimitsSection } from './LimitsSection';
import { limitRows } from './limit-rows';
import { MAX_SESSION_PHOTOS, PHOTO_MIMES, type SessionPhoto } from './photos';
import './sessions.css';

/** The newest browser-history rows shown; the panel keeps more. */
export const MAX_HISTORY_ROWS = 30;

export interface SessionMenuProps {
  /** "Codex": the name of the CLI, for the limits heading. */
  agentName: string;
  /** This CLI reports no remaining limit (OpenCode), and the menu says so. */
  limitsUnsupported?: boolean;
  /** This CLI has no thinking depth to set (OpenCode): the row is left out. */
  noThinkingDepth?: boolean;
  /** The calls of this session's Palinurus tools, confirmed to be its own (session-screen §3.4). */
  history: readonly BridgeRecord[];
  protection?: ProtectionStatus;
  /** Shown only when the panel knows them. */
  rights?: SessionRights;
  limits?: readonly LimitWindow[];
  photos: readonly SessionPhoto[];
  /** Why a photo cannot be attached right now, if so. */
  photoError?: string;
  busy: boolean;
  /** Opens the session's working folder in Finder. */
  onOpenFolder?: () => void;
  /** Asks to end the session; the tab confirms before anything stops. */
  onEnd: () => void;
  onKey: (data: string) => void;
  onAttach: (files: File[]) => void;
  onRemovePhoto: (id: string) => void;
  onClose: () => void;
}

const LEVEL_MARK: Record<ProtectionStatus['status'], string> = { none: '⚪', green: '🟢', orange: '🟠', red: '🔴' };

function accessLabel(access: SessionRights['folders'][number]['access']): string {
  return access === 'rw' ? t('읽기·쓰기', 'read and write') : access === 'ro' ? t('읽기만', 'read only') : t('막음', 'blocked');
}

const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1) || path;

const RESULT_LABEL: Record<BridgeRecord['status'], () => string> = {
  running: () => t('실행 중', 'running'),
  ok: () => t('완료', 'done'),
  error: () => t('오류', 'error'),
  declined: () => t('거절', 'declined'),
};

/**
 * The session's ▾ menu (session-screen §2, §3.4, §4.2-4.4, §5.1): browser history, working folder, folder rights, helper keys,
 * photos, thinking depth, remaining limit, and ending the session. Nothing here changes a session by itself except the keys.
 */
export function SessionMenu(p: SessionMenuProps) {
  const root = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [historyOpen, setHistoryOpen] = useState(false);

  useEffect(() => {
    root.current?.querySelector<HTMLElement>('button, input, select')?.focus();
  }, []);

  useEffect(() => {
    const away = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node) && !(e.target as Element).closest?.('[data-session-menu-button]')) p.onClose();
    };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [p.onClose]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    p.onClose();
  };

  const rows = p.history.slice(-MAX_HISTORY_ROWS).reverse();
  const canAttach = p.photos.length < MAX_SESSION_PHOTOS;

  return (
    <div className="ss-menu ss-session-menu" role="dialog" aria-label={t('세션 메뉴', 'Session menu')} ref={root} onKeyDown={onKeyDown} data-testid="session-menu">
      <section aria-label={t('브라우저 기록', 'Browser history')}>
        <button
          type="button"
          className="ss-item"
          aria-expanded={historyOpen}
          data-testid="session-menu-history"
          onClick={() => setHistoryOpen((v) => !v)}
        >
          <span className="ss-grow">{t('브라우저 기록', 'Browser history')}</span>
          <span className="ss-sub">{p.history.length}</span>
        </button>
        {historyOpen && (
          <ul className="ss-history" data-testid="session-history">
            {rows.length === 0 && <li className="ss-note">{t('이 세션이 부른 브라우저 도구가 아직 없습니다.', 'This session has not called a browser tool yet.')}</li>}
            {rows.map((r) => (
              <li key={r.id} data-status={r.status}>
                <b>{r.name}</b>
                <span className="ss-grow">{r.label}</span>
                <span>{RESULT_LABEL[r.status]()}</span>
                {r.ms !== undefined && <span>{r.ms < 1000 ? `${r.ms}ms` : `${(r.ms / 1000).toFixed(1)}s`}</span>}
              </li>
            ))}
          </ul>
        )}
      </section>

      {p.onOpenFolder && (
        <button type="button" className="ss-item" data-testid="session-menu-folder" onClick={() => { p.onOpenFolder?.(); p.onClose(); }}>
          <span className="ss-grow">{t('작업 폴더 열기', 'Open working folder')}</span>
        </button>
      )}

      {(p.protection || p.rights) && (
        <section aria-label={t('폴더 권한', 'Folder rights')} className="ss-rights" data-testid="session-rights">
          <h4>{t('폴더 권한', 'Folder rights')}</h4>
          {p.protection && p.protection.status !== 'none' && (
            <p className="ss-note" data-testid="session-protection">
              {LEVEL_MARK[p.protection.status]} {p.protection.reasons.join(' · ') || t('보호 중', 'Protected')}
            </p>
          )}
          {p.rights && (
            <ul>
              {p.rights.folders.map((f) => (
                <li key={f.path}>
                  <span className="ss-grow" title={f.path}>{baseName(f.path)}</span>
                  <span>{accessLabel(f.access)}</span>
                </li>
              ))}
              <li>
                <span className="ss-grow">{t('인터넷', 'Internet')}</span>
                <span>{p.rights.internet ? t('허용', 'allowed') : t('막음', 'blocked')}</span>
              </li>
            </ul>
          )}
        </section>
      )}

      <div className="ss-sep" role="separator" />
      <section aria-label={t('보조 키', 'Helper keys')}>
        <h4>{t('보조 키', 'Helper keys')}</h4>
        <div className="ss-keys">
          {HELPER_KEYS.map((k) => (
            <button key={k.id} type="button" className="ss-key" data-testid={`session-key-${k.id}`} onClick={() => p.onKey(k.data)}>
              {k.label}
            </button>
          ))}
        </div>
      </section>

      <section aria-label={t('사진', 'Photos')}>
        <input
          ref={fileInput}
          type="file"
          hidden
          multiple
          accept={PHOTO_MIMES.join(',')}
          data-testid="session-photo-input"
          onChange={(e) => {
            const files = [...(e.target.files ?? [])];
            e.target.value = '';
            if (files.length > 0) p.onAttach(files);
          }}
        />
        <button type="button" className="ss-item" disabled={!canAttach} data-testid="session-menu-photo" onClick={() => fileInput.current?.click()}>
          <span className="ss-grow">{t('사진 첨부', 'Attach a photo')}</span>
          <span className="ss-sub">{p.photos.length}/{MAX_SESSION_PHOTOS}</span>
        </button>
        {p.photoError && <p className="ss-note ss-error" role="alert" data-testid="session-photo-error">{p.photoError}</p>}
      </section>

      {!p.noThinkingDepth && (
        <section aria-label={t('생각 깊이', 'Thinking depth')}>
          <label className="ss-field">
            <span className="ss-grow">{t('생각 깊이', 'Thinking depth')}</span>
            <select disabled data-testid="session-thinking" aria-describedby="ss-thinking-note">
              <option>{t('기본', 'Default')}</option>
            </select>
          </label>
          <p className="ss-note" id="ss-thinking-note">{t('시작할 때 생각 깊이를 정하는 기능이 아직 없어 쓸 수 없습니다.', 'Not available yet: a session cannot be started with a thinking depth.')}</p>
        </section>
      )}

      <div className="ss-sep" role="separator" />
      <LimitsSection title={p.agentName} rows={limitRows(p.limits)} mode={p.limitsUnsupported ? 'unsupported' : undefined} />

      <div className="ss-sep" role="separator" />
      <button type="button" className="ss-item ss-danger" data-testid="session-menu-end" onClick={() => { p.onEnd(); p.onClose(); }}>
        <span className="ss-grow">{t('세션 끝내기', 'End session')}</span>
        {p.busy && <small className="ss-reason">{t('실행 중인 작업도 중지됩니다', 'The running task stops too')}</small>}
      </button>
    </div>
  );
}
