import { useEffect, useState, useSyncExternalStore } from 'react';
import { AUTONOMY_LEVELS, LEVEL_KINDS, SHOWN_KINDS, kindName, levelText, type Autonomy } from '../../../lib/autoallow/rules';
import { autoAllow, clearAllowLog, loadAllowLog, onAllowLogChange, type AutoAllowEntry, type AutoAllowState } from '../../../lib/autoallow/store';
import { t } from '../../../lib/i18n';
import type { Settings } from '../../../lib/settings';
import { AllowedSitesList } from '../settings/AllowedSitesList';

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

/** What the chosen level does with each kind of action: done unasked, or asked first. */
function LevelSummary({ level }: { level: Autonomy }) {
  const unasked = SHOWN_KINDS.filter((k) => (LEVEL_KINDS[level] as readonly string[]).includes(k));
  const asked = SHOWN_KINDS.filter((k) => !unasked.includes(k));
  return (
    <div className="lvl-sum" data-testid="autonomy-summary">
      <span className="lvl-sum-key">{t('묻지 않고', 'Unasked')}</span>
      <span className="lvl-sum-chips" data-testid="autonomy-unasked">
        {unasked.length ? unasked.map((k) => <span key={k} className="pill warn">{kindName(k)}</span>) : <span className="muted">{t('없음', 'Nothing')}</span>}
      </span>
      <span className="lvl-sum-key">{t('먼저 물어봄', 'Asked first')}</span>
      <span className="lvl-sum-chips" data-testid="autonomy-asked">
        {asked.map((k) => (
          <span key={k} className="pill ok">
            {kindName(k)}
          </span>
        ))}
      </span>
    </div>
  );
}

/**
 * Settings → Safety: how much the AI may do without asking, for every site at once. Like every
 * other setting it takes effect when picked; the loosest level takes a second, deliberate press,
 * as turning a safeguard off does elsewhere.
 */
export function AutonomySection({ settings, save }: AutonomySectionProps) {
  const { level } = useAutoAllow();
  const [confirmingHigh, setConfirmingHigh] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** "Ask before risky actions" was switched off in an older version: nothing is asked at all then. */
  const notAsking = settings.confirmRisky === false;

  const apply = async (next: Autonomy) => {
    setConfirmingHigh(false);
    setError(null);
    try {
      await autoAllow.setLevel(next);
      // A level means asking as it says: the older switches that asked less are put back.
      if (notAsking || settings.alwaysAskPay === false) await save({ ...settings, confirmRisky: true, alwaysAskPay: undefined });
    } catch (e) {
      setError(t(`바꾸지 못했습니다: ${(e as Error).message}`, `Could not change it: ${(e as Error).message}`));
    }
  };
  const pick = (next: Autonomy) => {
    if (next === 'high' && level !== 'high') return setConfirmingHigh(true);
    void apply(next);
  };

  return (
    <section id="set-autoallow" data-testid="auto-allow-settings">
      <h3 id="set-confirm">{t('권한', 'Permissions')}</h3>
      <p className="hint small lvl-lead">{t('AI가 버튼을 누르기 전에 얼마나 물어볼지 정합니다. 모든 사이트에 적용됩니다.', 'How much the AI asks before pressing a button. Applies on every site.')}</p>
      <div className="lvl-list" role="radiogroup" aria-label={t('권한', 'Permissions')}>
        {AUTONOMY_LEVELS.map((l) => {
          const text = levelText(l);
          return (
            <label key={l} className={`lvl-row${l === level ? ' on' : ''}`}>
              <input type="radio" name="autonomy" data-testid={`autonomy-${l}`} checked={l === level} onChange={() => pick(l)} />
              <span className="set-main">
                <span className="set-title">
                  {text.name}
                  {l === 'low' && <span className="pill plain">{t('기본', 'Default')}</span>}
                </span>
                <span className="set-desc">{text.desc}</span>
              </span>
            </label>
          );
        })}
      </div>
      {confirmingHigh && (
        <div className="warn-box" role="alertdialog" data-testid="autonomy-high-warning">
          <b>{t('결제·계정만 묻도록 바꿀까요?', 'Ask only for payments and accounts?')}</b>
          <p>{t('AI가 메시지 보내기와 삭제를 묻지 않고 누릅니다. 되돌리기 어려운 일입니다.', 'The AI will send messages and delete things without asking. That is hard to undo.')}</p>
          <div className="row tight end">
            <button className="ghost small-btn" data-testid="autonomy-high-keep" onClick={() => setConfirmingHigh(false)}>
              {t('그대로 두기', 'Keep as is')}
            </button>
            <button className="danger small-btn" data-testid="autonomy-high-confirm" onClick={() => void apply('high')}>
              {t('바꾸기', 'Change')}
            </button>
          </div>
        </div>
      )}
      {notAsking && (
        <div className="warn-box" data-testid="autonomy-not-asking">
          <b>{t('지금은 아무것도 묻지 않습니다', 'Nothing is asked now')}</b>
          <p>{t('예전 버전에서 "위험한 동작 전에 묻기"를 꺼 두어, 버튼을 묻지 않고 누릅니다.', '"Ask before risky actions" was switched off in an older version, so buttons are pressed without asking.')}</p>
          <div className="row tight end">
            <button className="small-btn" data-testid="autonomy-resume" onClick={() => void apply(level)}>
              {t('다시 묻기', 'Ask again')}
            </button>
          </div>
        </div>
      )}
      <LevelSummary level={level} />
      {error && (
        <p className="hint small warn" role="alert" data-testid="autonomy-error">
          {error}
        </p>
      )}
      <p className="hint small">{t('비밀번호·카드 입력 양식과 JavaScript 실행은 어느 단계에서도 묻습니다.', 'Password and card forms, and running JavaScript, are asked about at every level.')}</p>
      <AllowedSitesList settings={settings} save={save} />
      <details className="lvl-more" data-testid="auto-allow-log-fold">
        <summary>{t('묻지 않고 한 동작 기록', 'What was done without asking')}</summary>
        <AllowLog />
        <p className="hint small">
          {t(
            '같은 버튼이 1분 안에 10번 넘게(통틀어 30번 넘게) 묻지 않고 눌리면 "매번 묻기"로 돌아갑니다. 단계는 사람만 이 화면에서 바꿀 수 있고, 자동화 탭의 실행은 단계와 상관없이 묻지 않습니다.',
            'If the same button is pressed unasked more than 10 times within a minute (30 presses in all), the level goes back to "Ask every time". Only a person can change it, here; Automation runs do not ask, whatever the level.',
          )}
        </p>
      </details>
    </section>
  );
}
