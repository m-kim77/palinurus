import type { ReactNode } from 'react';
import type { ComponentProps, Dispatch, SetStateAction } from 'react';
import { t } from '../../../lib/i18n';
import type { BridgeState } from '../../bridge';
import { SessionMenu } from '../../sessions/SessionMenu';
import type { StartedOf } from '../../sessions/session-starts';
import type { SessionPhoto } from '../../sessions/photos';
import type { RunningSessionInfo } from '../../../lib/native/protocol';
import type { TerminalController } from '../../terminal';
import type { SessionPop } from './types';

interface Props {
  chatting?: boolean;
  session: RunningSessionInfo | null;
  terminal: TerminalController;
  bridge: BridgeState;
  menu: SessionPop;
  setMenu: Dispatch<SetStateAction<SessionPop>>;
  modeLabel: string;
  workspaceLabel: string;
  agentLabel: string;
  taskLabel: string;
  /** What the session started with, by session id. */
  startedOf: StartedOf;
  thinking: ComponentProps<typeof SessionMenu>['thinking'];
  photos: readonly SessionPhoto[];
  photoError: string | undefined;
  onInterrupt: () => void;
  onEnd: () => void;
  onAttach: (files: File[]) => void;
  onRemovePhoto: (sessionId: string, photoId: string) => void;
  viewSwitch?: ReactNode;
  extras?: ReactNode;
}

/** The session screen's status line: the activity dot, what runs where, ■ (stop the task) and the Session menu. */
export function TerminalSessionLine({
  chatting,
  session,
  terminal,
  bridge,
  menu,
  setMenu,
  modeLabel,
  workspaceLabel,
  agentLabel,
  taskLabel,
  startedOf,
  thinking,
  photos,
  photoError,
  onInterrupt,
  onEnd,
  onAttach,
  onRemovePhoto,
  viewSwitch,
  extras,
}: Props) {
  return (
    <>
      <div className="ss-line" data-testid="session-line">
        <span className="ss-mode">{modeLabel}</span>
        <span
          className={`terminal-activity-dot ${session ? (session.activity ?? 'busy') : 'off'}`}
          data-testid="terminal-activity"
          data-state={session ? (session.activity ?? 'busy') : 'off'}
          title={!session ? t('대기 중', 'Ready') : session.activity === 'idle' ? t('조용함 (출력 없음 30초)', 'Idle (no output for 30s)') : t('작업 중', 'Busy')}
        />
        <span className="ss-activity">{session?.activity === 'idle' || !session ? t('대기', 'Idle') : t('작업 중', 'Busy')}</span>
        {viewSwitch}
        <span className="grow" />
        {session && (
          <>
            {!chatting && <button
              type="button"
              className="ghost small-btn"
              data-testid="session-interrupt"
              disabled={session.activity === 'idle'}
              aria-label={t('작업 중단', 'Stop the current task')}
              title={t('작업 중단 (Esc 한 번)', 'Stop the current task (one Esc)')}
              onClick={onInterrupt}
            >
              ■
            </button>}
            <span className="ss-anchor">
              <button
                type="button"
                className="ghost small-btn"
                data-testid="session-menu-button"
                data-session-menu-button
                aria-haspopup="dialog"
                aria-expanded={menu === 'session'}
                onClick={() => setMenu((m) => (m === 'session' ? null : 'session'))}
              >
                {t('세션 ···', 'Session ···')}
              </button>
              {menu === 'session' && (
                <div className="ss-pop">
                  <SessionMenu
                    agentName={agentLabel}
                    limitsUnsupported={session.agent === 'opencode'}
                    thinking={thinking}
                    history={bridge.records.filter((r) => r.sessionId === session.session_id)}
                    protection={session.protection}
                    rights={startedOf.get(session.session_id)?.rights}
                    limits={terminal.limits[session.session_id]}
                    photos={photos}
                    photoError={photoError}
                    busy={session.activity !== 'idle'}
                    onOpenFolder={() => terminal.openFolder(session.workspace_id)}
                    onEnd={onEnd}
                    onKey={(data) => terminal.sendInput(data, session.session_id)}
                    onAttach={onAttach}
                    onRemovePhoto={(id) => onRemovePhoto(session.session_id, id)}
                    onClose={() => setMenu(null)}
                  />
                </div>
              )}
            </span>
        </>
      )}
    </div>
    {session && (
      <div className="ss-workspace">
        <span className="terminal-status-text ell grow" title={agentLabel}>
          {workspaceLabel}{taskLabel && taskLabel !== '—' && ' · ' + taskLabel}
        </span>
        {extras}
      </div>
    )}
    </>
  );
}
