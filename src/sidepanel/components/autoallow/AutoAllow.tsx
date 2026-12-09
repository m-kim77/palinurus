import { useEffect, useState, useSyncExternalStore } from 'react';
import { ALLOW_KINDS, DEFAULT_HOURS, DEFAULT_KINDS, DURATION_HOURS, kindName, parseAllowSites, remainingMs, remainingText, type AllowKind } from '../../../lib/autoallow/rules';
import { autoAllow, clearAllowLog, loadAllowLast, loadAllowLog, onAllowLogChange, type AutoAllowEntry, type AutoAllowState } from '../../../lib/autoallow/store';
import { t } from '../../../lib/i18n';
import { Check, More } from '../settings/fields';

const TICK_MS = 1000;
const LOG_SHOWN = 50;
/** How the store names a press made from the chat (see useChat). */
const CHAT = 'chat';

/** What ticking a kind lets through, where the name alone does not say it. */
const KIND_DESC: Partial<Record<AllowKind, () => string>> = {
  save: () => t('승인(Approve) 버튼이 여기에 듭니다. 저장·적용 버튼은 원래도 묻지 않습니다.', 'Covers Approve buttons. Plain save and apply buttons are not asked about in the first place.'),
  delete: () => t('되돌리기 어렵습니다. 필요할 때만 켜세요. 계정·회원 삭제는 항상 묻습니다.', 'Hard to undo: tick only when you need it. Deleting an account is always asked about.'),
  upload: () => t('연결한 폴더의 파일을 이 사이트에 묻지 않고 올립니다.', 'Files of the connected folders go to these sites without asking.'),
};

const subscribe = (l: () => void) => autoAllow.subscribe(l);
const snapshot = () => autoAllow.state;

export function useAutoAllow(): AutoAllowState {
  return useSyncExternalStore(subscribe, snapshot);
}

/** The time the rule has left, counted down while it is on. */
function useRemaining(state: AutoAllowState): number {
  const [now, setNow] = useState(() => Date.now());
  const on = !!state.rule;
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, [on]);
  return remainingMs(state.rule, now);
}

/** Across the top of the panel, whatever tab is shown: auto-allow is on, for how long, and one press to switch it off. */
export function AutoAllowBar({ onOpen }: { onOpen: () => void }) {
  const state = useAutoAllow();
  const left = useRemaining(state);
  if (!state.rule && state.ended)
    return (
      <div className="intercept-bar" data-testid="auto-allow-ended" role="status">
        <span className="grow">{state.ended}</span>
        <button className="link" data-testid="auto-allow-ended-close" onClick={() => autoAllow.dismissEnded()}>
          {t('닫기', 'Close')}
        </button>
      </div>
    );
  if (!state.rule) return null;
  return (
    <div className="intercept-bar" data-testid="auto-allow-bar" role="status">
      <span className="grow ell" title={state.rule.sites.join(', ')}>
        {t('자동 허용 중', 'Auto-allow on')} · <span data-testid="auto-allow-left">{t(`남은 시간 ${remainingText(left)}`, `${remainingText(left)} left`)}</span>
      </span>
      <button className="link" data-testid="auto-allow-bar-open" onClick={onOpen}>
        {t('기록', 'Record')}
      </button>
      <button className="link" data-testid="auto-allow-bar-stop" onClick={() => void autoAllow.stop()}>
        {t('끄기', 'Turn off')}
      </button>
    </div>
  );
}

function hostOf(url?: string): string {
  try {
    const u = new URL(url ?? '');
    return /^https?:$/.test(u.protocol) ? u.host : '';
  } catch {
    return '';
  }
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
            {entry.url} · {t('규칙', 'rule')} {entry.pattern}
          </small>
        </div>
      ))}
      {log.length > LOG_SHOWN && <p className="hint small">{t(`최근 ${LOG_SHOWN}건만 보여 줍니다.`, `Showing the latest ${LOG_SHOWN}.`)}</p>}
    </div>
  );
}

interface AutoAllowSectionProps {
  /** "Ask before risky actions" is on: without it nothing is asked, so there is nothing to auto-allow. */
  asks: boolean;
  /** The page in the tab being worked in, to add its site with one press. */
  pageUrl?: string;
}

/** Settings → Safety: switch auto-allow on for some sites, kinds of action and hours; and the record of what it let through. */
export function AutoAllowSection({ asks, pageUrl }: AutoAllowSectionProps) {
  const state = useAutoAllow();
  const left = useRemaining(state);
  const [sites, setSites] = useState('');
  const [kinds, setKinds] = useState<AllowKind[]>([...DEFAULT_KINDS]);
  const [hours, setHours] = useState<number>(DEFAULT_HOURS);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    // What was typed the last time; never whether it was on, and deleting is ticked again each time.
    void loadAllowLast().then(
      (last) => {
        if (!last) return;
        setSites((cur) => cur || last.sites);
        setKinds(ALLOW_KINDS.filter((k) => last.kinds.includes(k) && k !== 'delete'));
        if ((DURATION_HOURS as readonly number[]).includes(last.hours)) setHours(last.hours);
      },
      () => undefined, // Nothing remembered: the form starts empty.
    );
  }, []);

  const on = !!state.rule;
  const pageHost = hostOf(pageUrl);
  const start = async () => {
    setStarting(true);
    try {
      setError(await autoAllow.start(sites, kinds, hours));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setStarting(false);
    }
  };
  const toggle = (kind: AllowKind, ticked: boolean) => setKinds((cur) => ALLOW_KINDS.filter((k) => (k === kind ? ticked : cur.includes(k))));

  return (
    <section id="set-autoallow" data-testid="auto-allow-settings">
      <h3>{t('자동 허용', 'Auto-allow')}</h3>
      <p className="hint small">
        {t(
          '정한 사이트에서, 고른 종류의 동작만, 정한 시간 동안 묻지 않고 허용합니다. 채팅과 MCP에 적용됩니다. 그 밖의 경우에는 지금처럼 묻습니다.',
          'For the hours you choose, on the sites you list, the kinds of action you tick are allowed without asking. Applies to the chat and to MCP. Everything else is asked about as before.',
        )}
      </p>
      {!asks && <p className="hint small warn">{t('"위험한 동작 전에 묻기"가 꺼져 있어 지금은 파일 올리기만 묻습니다. 버튼에 대한 자동 허용은 그 확인이 켜져 있을 때만 의미가 있습니다.', '"Ask before risky actions" is off, so only file uploads are asked about now. Auto-allow for buttons only matters while that is on.')}</p>}
      {on && state.rule ? (
        <div className="aa-on" data-testid="auto-allow-on">
          <b>{t(`켜져 있음 · 남은 시간 ${remainingText(left)}`, `On · ${remainingText(left)} left`)}</b>
          <small className="muted">{state.rule.sites.join(', ')}</small>
          <small className="muted">{state.rule.kinds.map(kindName).join(', ')}</small>
          <div className="row tight end">
            <button className="danger small-btn" data-testid="auto-allow-stop" onClick={() => void autoAllow.stop()}>
              {t('지금 끄기', 'Turn off now')}
            </button>
          </div>
        </div>
      ) : (
        <>
          <label className="field">
            <span>{t('사이트 (한 줄에 하나)', 'Sites (one per line)')}</span>
            <textarea rows={3} data-testid="auto-allow-sites" placeholder={'blog.naver.com\n*.tistory.com'} value={sites} onChange={(e) => setSites(e.target.value)} />
          </label>
          {pageHost && !parseAllowSites(sites).sites.includes(pageHost) && (
            <button className="link" data-testid="auto-allow-add-page" onClick={() => setSites((cur) => (cur.trim() ? `${cur.trim()}\n${pageHost}` : pageHost))}>
              {t(`지금 보는 사이트 넣기: ${pageHost}`, `Add the site in view: ${pageHost}`)}
            </button>
          )}
          {ALLOW_KINDS.map((kind) => (
            <Check
              key={kind}
              testId={`auto-allow-kind-${kind}`}
              checked={kinds.includes(kind)}
              onChange={(ticked) => toggle(kind, ticked)}
              label={kindName(kind)}
              desc={KIND_DESC[kind]?.()}
            />
          ))}
          <Check testId="auto-allow-kind-pay" checked={false} disabled onChange={() => undefined} label={kindName('pay')} desc={t('자동 허용할 수 없습니다. 결제·구매는 항상 묻습니다.', 'Cannot be auto-allowed. Paying and buying are always asked about.')} />
          <div className="field">
            <span>{t('시간', 'For')}</span>
            <div className="seg" role="radiogroup" aria-label={t('자동 허용 시간', 'Auto-allow duration')}>
              {DURATION_HOURS.map((h) => (
                <button key={h} role="radio" aria-checked={hours === h} className={hours === h ? 'on' : ''} data-testid={`auto-allow-hours-${h}`} onClick={() => setHours(h)}>
                  {t(`${h}시간`, `${h} h`)}
                </button>
              ))}
            </div>
          </div>
          {error && (
            <p className="hint small warn" role="alert" data-testid="auto-allow-error">
              {error}
            </p>
          )}
          <div className="row tight end">
            <button className="primary small-btn" data-testid="auto-allow-start" disabled={starting} onClick={() => void start()}>
              {t('자동 허용 켜기', 'Turn on auto-allow')}
            </button>
          </div>
        </>
      )}
      <More>
        {t(
          '"blog.naver.com"은 그 주소만, "*.tistory.com"은 하위 도메인을 뜻합니다(https만. http는 포트를 적었거나 localhost일 때만). 비밀번호나 결제 정보 입력란이 있는 양식, 저장된 로그인·본인정보 입력, JavaScript 실행은 자동 허용하지 않고 항상 묻습니다. 같은 버튼이 1분 안에 10번 넘게(또는 통틀어 30번 넘게) 눌리면 자동 허용이 꺼집니다. 시간이 지나거나 브라우저를 닫으면 꺼지고, 사람만 이 화면에서 켤 수 있습니다.',
          '"blog.naver.com" is that host only; "*.tistory.com" is its subdomains (https only; http only with a named port or on localhost). A form with a password or payment field, filling a saved login or identity, and running JavaScript are never auto-allowed. If the same button is pressed more than 10 times within a minute (or more than 30 presses in all), auto-allow switches itself off. It ends when its time is over or the browser is closed, and only a person can switch it on, here.',
        )}
      </More>
      <AllowLog />
    </section>
  );
}
