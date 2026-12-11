import { useEffect, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { AUTONOMY_LEVELS, kindName, levelText, type Autonomy } from '../../../lib/autoallow/rules';
import { autoAllow, clearAllowLog, loadAllowLog, onAllowLogChange, type AutoAllowEntry, type AutoAllowState } from '../../../lib/autoallow/store';
import { t } from '../../../lib/i18n';
import type { Settings } from '../../../lib/settings';
import { More } from '../settings/fields';

const LOG_SHOWN = 50;
/** How the store names a press made from the chat (see useChat). */
const CHAT = 'chat';

const subscribe = (l: () => void) => autoAllow.subscribe(l);
const snapshot = () => autoAllow.state;

export function useAutoAllow(): AutoAllowState {
  return useSyncExternalStore(subscribe, snapshot);
}

/** Across the top of the panel, whatever tab is shown, when the level went back to asking by itself. */
export function AutoAllowBar({ onOpen }: { onOpen: () => void }) {
  const state = useAutoAllow();
  if (!state.ended) return null;
  return (
    <div className="intercept-bar" data-testid="auto-allow-ended" role="status">
      <span className="grow">{state.ended}</span>
      <button className="link" data-testid="auto-allow-bar-open" onClick={onOpen}>
        {t('설정', 'Settings')}
      </button>
      <button className="link" data-testid="auto-allow-ended-close" onClick={() => autoAllow.dismissEnded()}>
        {t('닫기', 'Close')}
      </button>
    </div>
  );
}

const clock = (at: number) => new Date(at).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });

function useAllowLog(): AutoAllowEntry[] {
  const [log, setLog] = useState<AutoAllowEntry[]>([]);
  useEffect(() => {
    let live = true;
    const read = () =>
      void loadAllowLog().then(
        (entries) => live && setLog(entries),
        // Unreadable storage shows as an empty record; the rule itself refuses to allow what it cannot write down.
        () => live && setLog([]),
      );
    read();
    const stop = onAllowLogChange(read);
    return () => {
      live = false;
      stop();
    };
  }, []);
  return log;
}

/** What auto-allow let through, newest first. */
function AllowLog() {
  const log = useAllowLog();
  return (
    <div className="aa-log" data-testid="auto-allow-log">
      <div className="card-head">
        <small className="muted">{t(`자동 허용 기록 ${log.length}건`, `Auto-allow record · ${log.length}`)}</small>
        <span className="spacer" />
        {log.length > 0 && (
          <button className="ghost small-btn" data-testid="auto-allow-log-clear" onClick={() => void clearAllowLog()}>
            {t('기록 지우기', 'Clear')}
          </button>
        )}
      </div>
      {!log.length && <p className="hint small">{t('아직 자동 허용한 동작이 없습니다.', 'Nothing has been auto-allowed yet.')}</p>}
      {log.slice(0, LOG_SHOWN).map((entry, i) => (
        <div key={`${entry.at}-${i}`} className="aa-row" data-testid="auto-allow-log-row">
          <div className="aa-what">
            <b>{entry.what}</b>
            <span className="badge">{kindName(entry.category)}</span>
          </div>
          <small className="muted ell" title={entry.url}>
            {clock(entry.at)} · {entry.tabTitle || t('탭', 'tab')}
            {entry.tabId != null ? ` (#${entry.tabId})` : ''} · {entry.by === CHAT ? t('채팅', 'chat') : entry.by}
          </small>
          <small className="muted ell" title={entry.url}>
            {entry.url} · {entry.level ? levelText(entry.level).name : `${t('규칙', 'rule')} ${entry.pattern ?? ''}`}
          </small>
        </div>
      ))}
      {log.length > LOG_SHOWN && <p className="hint small">{t(`최근 ${LOG_SHOWN}건만 보여 줍니다.`, `Showing the latest ${LOG_SHOWN}.`)}</p>}
    </div>
  );
}

interface AutonomySectionProps {
  settings: Settings;
  save: (s: Settings) => Promise<void> | void;
}

/** The three stops, with the track filled up to the chosen one. Arrow keys move between them. */
function AutonomySlider({ value, onChange }: { value: Autonomy; onChange: (level: Autonomy) => void }) {
  const index = AUTONOMY_LEVELS.indexOf(value);
  const move = (step: number) => onChange(AUTONOMY_LEVELS[Math.min(AUTONOMY_LEVELS.length - 1, Math.max(0, index + step))]);
  return (
    <div className="autonomy">
      <div
        className="autonomy-track"
        role="radiogroup"
        aria-label={t('AI 자율성', 'AI autonomy')}
        style={{ '--stop': index } as CSSProperties}
        onKeyDown={(e) => {
          if (e.key === 'ArrowRight' || e.key === 'ArrowUp') move(1);
          else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') move(-1);
          else return;
          e.preventDefault();
        }}
      >
        <span className="autonomy-fill" aria-hidden="true" />
        {AUTONOMY_LEVELS.map((level, i) => (
          <button
            key={level}
            role="radio"
            aria-checked={level === value}
            aria-label={levelText(level).name}
            tabIndex={level === value ? 0 : -1}
            className={`autonomy-stop${level === value ? ' on' : ''}${i < index ? ' passed' : ''}`}
            data-testid={`autonomy-${level}`}
            onClick={() => onChange(level)}
          >
            <span className="autonomy-dot" />
          </button>
        ))}
      </div>
      <div className="autonomy-names" aria-hidden="true">
        {AUTONOMY_LEVELS.map((level) => (
          <button key={level} tabIndex={-1} className={level === value ? 'on' : ''} onClick={() => onChange(level)}>
            {levelText(level).name}
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * Settings → Safety: how much the AI may do without asking, for every site at once. A new level
 * takes effect only when applied, so a slip of the slider changes nothing.
 */
export function AutonomySection({ settings, save }: AutonomySectionProps) {
  const { level } = useAutoAllow();
  const [picked, setPicked] = useState<Autonomy>(level);
  const [error, setError] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  /** "Ask before risky actions" was switched off before the levels: nothing is asked at all then. */
  const notAsking = settings.confirmRisky === false;

  useEffect(() => setPicked(level), [level]);

  const apply = async () => {
    setApplying(true);
    setError(null);
    try {
      await autoAllow.setLevel(picked);
      // A level means asking as it says: the older switches that asked less are put back.
      if (notAsking || settings.alwaysAskPay === false) await save({ ...settings, confirmRisky: true, alwaysAskPay: undefined });
    } catch (e) {
      setError(t(`적용하지 못했습니다: ${(e as Error).message}`, `Could not apply: ${(e as Error).message}`));
    } finally {
      setApplying(false);
    }
  };

  const text = levelText(picked);
  const changed = picked !== level || notAsking;
  return (
    <section id="set-autoallow" data-testid="auto-allow-settings">
      <h3 id="set-confirm">{t('권한', 'Permissions')}</h3>
      <div className="autonomy-card">
        <AutonomySlider value={picked} onChange={setPicked} />
        <div className="autonomy-desc" data-testid="autonomy-desc">
          <b>{text.title}</b>
          <p>{text.desc}</p>
          {changed && (
            <button className="primary autonomy-apply" data-testid="autonomy-apply" disabled={applying} onClick={() => void apply()}>
              {t('적용하기', 'Apply')}
            </button>
          )}
        </div>
      </div>
      {notAsking && (
        <p className="hint small warn" data-testid="autonomy-not-asking">
          {t('지금은 "위험한 동작 전에 묻기"가 꺼져 있어 버튼을 묻지 않고 누릅니다. 단계를 적용하면 다시 묻습니다.', '"Ask before risky actions" is off now, so buttons are pressed without asking. Applying a level turns asking back on.')}
        </p>
      )}
      {error && (
        <p className="hint small warn" role="alert" data-testid="autonomy-error">
          {error}
        </p>
      )}
      <p className="hint small">
        {t(
          '모든 사이트에 적용되며 채팅과 MCP에 쓰입니다. 결제·구매, 계정 탈퇴·본인인증, 비밀번호나 카드 정보가 들어간 양식, JavaScript 실행은 어느 단계에서도 항상 물어봐요.',
          'Applies on every site, to the chat and to MCP. Paying and buying, leaving an account or verifying identity, a form with a password or card field, and running JavaScript are asked about at every level.',
        )}
      </p>
      <More>
        {t(
          '같은 버튼이 1분 안에 10번 넘게(또는 통틀어 30번 넘게) 묻지 않고 눌리면 "매번 허락 받기"로 돌아갑니다. 단계는 사람만 이 화면에서 바꿀 수 있고, AI나 MCP 도구로는 바꿀 수 없습니다. 자동화 탭의 실행은 이 설정과 상관없이 묻지 않습니다.',
          'If the same button is pressed unasked more than 10 times within a minute (or more than 30 presses in all), the level goes back to "Ask every time". Only a person can change the level, here; no AI or MCP tool can. Runs in the Automation tab do not ask, whatever the level.',
        )}
      </More>
      <details className="fold" data-testid="auto-allow-log-fold">
        <summary>{t('묻지 않고 한 동작 기록', 'What was done without asking')}</summary>
        <AllowLog />
      </details>
    </section>
  );
}
