import { useEffect, useState } from 'react';
import { kindName, levelText } from '../../../lib/autoallow/rules';
import { clearAllowLog, loadAllowLog, onAllowLogChange, type AutoAllowEntry } from '../../../lib/autoallow/store';
import { t } from '../../../lib/i18n';

const LOG_SHOWN = 50;
/** How the store names a press made from the chat (see useChat). */
const CHAT = 'chat';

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

/** What let the entry through: the user's rule, the level, or (older records) a site entry. */
function reasonOf(entry: AutoAllowEntry): string {
  if (entry.rule) return t(`규칙: "${entry.rule.text}" · ${entry.rule.site}`, `Rule: "${entry.rule.text}" · ${entry.rule.site}`);
  if (entry.level) return levelText(entry.level).name;
  return `${t('규칙', 'rule')} ${entry.pattern ?? ''}`;
}

/** What went through without asking, newest first. */
export function AllowLog() {
  const log = useAllowLog();
  const [error, setError] = useState('');
  const clear = () => {
    setError('');
    clearAllowLog().catch((e: unknown) => setError(t(`지우지 못했습니다: ${(e as Error).message}`, `Could not clear it: ${(e as Error).message}`)));
  };
  return (
    <div className="aa-log" data-testid="auto-allow-log">
      <div className="card-head">
        <small className="muted">{t(`묻지 않고 한 동작 ${log.length}건`, `Done without asking · ${log.length}`)}</small>
        <span className="spacer" />
        {log.length > 0 && (
          <button className="ghost small-btn" data-testid="auto-allow-log-clear" onClick={clear}>
            {t('기록 지우기', 'Clear')}
          </button>
        )}
      </div>
      {error && (
        <p className="hint small warn" role="alert">
          {error}
        </p>
      )}
      {!log.length && <p className="hint small">{t('아직 묻지 않고 한 동작이 없습니다.', 'Nothing has been done without asking yet.')}</p>}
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
            {entry.url} · {reasonOf(entry)}
          </small>
        </div>
      ))}
      {log.length > LOG_SHOWN && <p className="hint small">{t(`최근 ${LOG_SHOWN}건만 보여 줍니다.`, `Showing the latest ${LOG_SHOWN}.`)}</p>}
    </div>
  );
}
