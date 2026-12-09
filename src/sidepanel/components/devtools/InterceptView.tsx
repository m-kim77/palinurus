import { useEffect, useState, useSyncExternalStore } from 'react';
import { isControllableUrl } from '../../../lib/browser/actions';
import { scopeLabel } from '../../../lib/browser/fixed-headers';
import { interceptor } from '../../../lib/intercept/interceptor';
import { AUTO_PASS_CHOICES, DEFAULT_INTERCEPT, checkIntercept, editOf, type InterceptConfig, type InterceptKind, type PausedRequest, type RequestEdit } from '../../../lib/intercept/rules';
import { t } from '../../../lib/i18n';

/** Re-renders when interception starts, stops, or its queue changes. */
export function useIntercept() {
  return useSyncExternalStore(subscribeIntercept, readIntercept);
}
const subscribeIntercept = (onChange: () => void) => interceptor.subscribe(onChange);
const readIntercept = () => interceptor.state;

/**
 * Interception never outlives what the user is looking at: it ends when the panel turns to another
 * tab of the browser, and when the developer tools are switched off in the settings.
 */
export function useInterceptGuard(targetTabId: number | undefined, devtoolsShown: boolean): void {
  const state = useIntercept();
  useEffect(() => {
    if (!state.on) return;
    if (!devtoolsShown) void interceptor.stop(t('개발자 도구를 꺼서 가로채기도 꺼졌습니다.', 'Interception was switched off with the developer tools.'));
    else if (targetTabId != null && targetTabId !== state.tabId) void interceptor.stop(t('다른 탭으로 옮겨 가로채기가 꺼졌습니다.', 'Interception was switched off: the panel moved to another tab.'));
  }, [state.on, state.tabId, targetTabId, devtoolsShown]);
}

/** Shown on every tab of the panel while requests are being held: a stalled page must never be a mystery. */
export function InterceptBar({ onOpen }: { onOpen: () => void }) {
  const state = useIntercept();
  // Ended without the user asking (the tab went away, the panel moved on): said where they are, until they close it.
  if (!state.on && state.note)
    return (
      <div className="intercept-bar" data-testid="intercept-ended" role="status">
        <span className="grow">{state.note}</span>
        <button className="link" data-testid="intercept-ended-close" onClick={() => interceptor.dismissNote()}>
          {t('닫기', 'Close')}
        </button>
      </div>
    );
  if (!state.on) return null;
  return (
    <div className="intercept-bar" data-testid="intercept-bar" role="status">
      <span className="grow ell">
        {t(`가로채는 중 · ${scopeLabel(state.config?.scope ?? '')} · 대기 ${state.queue.length}`, `Intercepting · ${scopeLabel(state.config?.scope ?? '')} · ${state.queue.length} waiting`)}
      </span>
      <button className="link" data-testid="intercept-bar-open" onClick={onOpen}>
        {t('보기', 'Open')}
      </button>
      <button className="link" data-testid="intercept-bar-stop" onClick={() => void interceptor.stop()}>
        {t('끄기', 'Stop')}
      </button>
    </div>
  );
}

// What the user last typed, for the next time the tab is opened. Never whether it was on.
let remembered: InterceptConfig = DEFAULT_INTERCEPT;

const KINDS: { key: InterceptKind; label: () => string }[] = [
  { key: 'xhr', label: () => 'XHR · Fetch' },
  { key: 'document', label: () => t('페이지 이동', 'Page loads') },
  { key: 'other', label: () => t('그 밖 (스크립트·이미지 등)', 'Others (scripts, images …)') },
];

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function HeldEditor({ held, onError }: { held: PausedRequest; onError: (message: string) => void }) {
  const [edit, setEdit] = useState<RequestEdit>(() => editOf(held));
  const act = (job: () => Promise<void>) => () => void job().then(() => onError(''), (e) => onError(errorText(e)));
  return (
    <div className="ic-editor" data-testid="intercept-editor">
      <div className="row tight">
        <input className="ic-method mono" value={edit.method} aria-label={t('메서드', 'Method')} data-testid="intercept-method" onChange={(e) => setEdit({ ...edit, method: e.target.value })} />
        <input className="mono" value={edit.url} aria-label={t('주소', 'URL')} data-testid="intercept-url" onChange={(e) => setEdit({ ...edit, url: e.target.value })} />
      </div>
      <label className="field">
        <span>{t('헤더', 'Headers')}</span>
        <textarea className="mono" rows={6} spellCheck={false} value={edit.headers} data-testid="intercept-headers" onChange={(e) => setEdit({ ...edit, headers: e.target.value })} />
      </label>
      {held.bodyKnown ? (
        <label className="field">
          <span>{t('본문', 'Body')}</span>
          <textarea className="mono" rows={3} spellCheck={false} value={edit.body} data-testid="intercept-body" onChange={(e) => setEdit({ ...edit, body: e.target.value })} />
        </label>
      ) : (
        <p className="hint small">{t('본문이 커서 불러오지 못했습니다. 본문은 그대로 나갑니다.', 'The body is too large to show. It goes out as it is.')}</p>
      )}
      <div className="row">
        <button data-testid="intercept-send-edited" onClick={act(() => interceptor.send(held.id, edit))}>
          {t('고쳐서 보내기', 'Send as edited')}
        </button>
        <button className="ghost" data-testid="intercept-send" onClick={act(() => interceptor.send(held.id))}>
          {t('그대로 보내기', 'Send unchanged')}
        </button>
        <button className="ghost danger" data-testid="intercept-drop" onClick={act(() => interceptor.drop(held.id))}>
          {t('버리기', 'Drop')}
        </button>
      </div>
    </div>
  );
}

interface SetupProps {
  cfg: InterceptConfig;
  onChange: (cfg: InterceptConfig) => void;
  /** Interception is on: the settings it runs with are shown but cannot be changed. */
  locked: boolean;
  pageHost: string;
}

/** What to hold: the one site, the kinds of request, and how long a request may wait. */
function InterceptSetup({ cfg, onChange, locked, pageHost }: SetupProps) {
  const toggleKind = (kind: InterceptKind) => onChange({ ...cfg, kinds: cfg.kinds.includes(kind) ? cfg.kinds.filter((k) => k !== kind) : [...cfg.kinds, kind] });
  return (
    <>
      <label className="field">
        <span>{t('범위 (사이트 하나, 필수)', 'Scope (one site, required)')}</span>
        <div className="row tight">
          <input className="mono" value={cfg.scope} disabled={locked} placeholder="api.example.com" data-testid="intercept-scope" onChange={(e) => onChange({ ...cfg, scope: e.target.value })} />
          <button className="ghost" disabled={locked || !pageHost} data-testid="intercept-use-page" onClick={() => onChange({ ...cfg, scope: pageHost })}>
            {t('이 페이지', 'This page')}
          </button>
        </div>
      </label>
      <div className="ic-kinds" role="group" aria-label={t('가로챌 요청 종류', 'Kinds of request to intercept')}>
        {KINDS.map((k) => (
          <label key={k.key} className="ic-kind">
            <input type="checkbox" checked={cfg.kinds.includes(k.key)} disabled={locked} data-testid={`intercept-kind-${k.key}`} onChange={() => toggleKind(k.key)} />
            {k.label()}
          </label>
        ))}
      </div>
      <label className="ic-auto">
        <span>{t('오래 기다린 요청', 'A request left waiting')}</span>
        <select value={cfg.autoPassSec} disabled={locked} data-testid="intercept-auto-pass" onChange={(e) => onChange({ ...cfg, autoPassSec: Number(e.target.value) })}>
          {AUTO_PASS_CHOICES.map((s) => (
            <option key={s} value={s}>
              {s ? t(`${s}초 뒤 그대로 통과`, `goes out unchanged after ${s} s`) : t('내가 보낼 때까지 기다림', 'waits until I send it')}
            </option>
          ))}
        </select>
      </label>
    </>
  );
}

/** The held requests, oldest first, and the editor of the chosen one. */
function InterceptQueue({ onError }: { onError: (message: string) => void }) {
  const state = useIntercept();
  const [selected, setSelected] = useState<string | null>(null);
  const [, tick] = useState(0);
  const waiting = state.queue.length;
  // The seconds a request has waited are shown; they move only while something waits.
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [waiting]);
  const held = state.queue.find((q) => q.id === selected) ?? state.queue[0];

  return (
    <div className="ic-queue" data-testid="intercept-queue">
      <div className="ic-queue-head">
        <b>{t(`대기 중 ${waiting}`, `${waiting} waiting`)}</b>
        {state.autoPassed > 0 && <span className="small muted">{t(`· 저절로 통과 ${state.autoPassed}`, `· ${state.autoPassed} went out by themselves`)}</span>}
        <span className="spacer" />
        {waiting > 1 && (
          <button className="ghost" data-testid="intercept-send-all" onClick={() => void interceptor.sendAll().then(() => onError(''), (e) => onError(errorText(e)))}>
            {t('모두 그대로 보내기', 'Send all unchanged')}
          </button>
        )}
      </div>
      {state.queue.map((q) => (
        <button key={q.id} className={`g-row mono ic-row${held?.id === q.id ? ' sel' : ''}`} aria-current={held?.id === q.id ? 'true' : undefined} data-testid="intercept-row" onClick={() => setSelected(q.id)}>
          <span className="ic-m">{q.method}</span>
          <span className="ic-url">{q.url.replace(/^https?:\/\//, '')}</span>
          <span className="muted num">{Math.max(0, Math.round((Date.now() - q.pausedAt) / 1000))}s</span>
        </button>
      ))}
      {held ? <HeldEditor key={held.id} held={held} onError={onError} /> : <p className="hint center">{t('아직 멈춘 요청이 없습니다. 페이지에서 요청을 일으켜 보세요.', 'No request is held yet. Make the page send one.')}</p>}
    </div>
  );
}

const hostOfTab = (tab: chrome.tabs.Tab | null): string => {
  try {
    return tab?.url ? new URL(tab.url).host : '';
  } catch {
    return '';
  }
};

/** Intercept: hold the requests of one site before they leave. Nothing here is reachable by the AI. */
export function InterceptView({ target }: { target: chrome.tabs.Tab | null }) {
  const state = useIntercept();
  const [cfg, setCfg] = useState<InterceptConfig>(state.config ?? remembered);
  const [error, setError] = useState('');
  const [starting, setStarting] = useState(false);
  useEffect(() => {
    remembered = cfg;
  }, [cfg]);
  const canControl = target?.id != null && isControllableUrl(target.url);
  const start = () => {
    const problem = checkIntercept(cfg, target?.url);
    if (problem) return setError(problem);
    if (target?.id == null) return;
    setStarting(true);
    void interceptor
      .start(target.id, cfg, target.url)
      .then(
        () => setError(''),
        (e) => setError(errorText(e)),
      )
      .finally(() => setStarting(false));
  };

  return (
    <div className="intercept" data-testid="intercept">
      <div className="ic-form">
        <InterceptSetup cfg={state.on && state.config ? state.config : cfg} onChange={setCfg} locked={state.on} pageHost={hostOfTab(target)} />
        <div className="row">
          {state.on ? (
            <button className="danger" data-testid="intercept-stop" onClick={() => void interceptor.stop()}>
              {t('가로채기 끄기', 'Stop intercepting')}
            </button>
          ) : (
            <button data-testid="intercept-start" disabled={!canControl || starting} onClick={start}>
              {t('가로채기 켜기', 'Start intercepting')}
            </button>
          )}
          <span className="hint small grow">
            {state.on
              ? t(`${scopeLabel(state.config?.scope ?? '')}로 가는 요청을 여기서 멈춥니다. 패널을 닫으면 저절로 꺼집니다.`, `Requests to ${scopeLabel(state.config?.scope ?? '')} stop here. Closing the panel switches this off.`)
              : t('켜 두면 범위 안의 요청이 여기서 보내 줄 때까지 멈추고, 그동안 페이지도 멈춥니다.', 'While on, requests in the scope wait here until you send them, and the page waits with them.')}
          </span>
        </div>
        {error && (
          <p className="status bad" data-testid="intercept-error" role="alert">
            {error}
          </p>
        )}
        {!canControl && !state.on && <p className="hint small">{t('웹 페이지가 열린 탭에서만 켤 수 있습니다.', 'It can only be switched on for a tab with a web page.')}</p>}
      </div>
      {state.on && <InterceptQueue onError={setError} />}
    </div>
  );
}
