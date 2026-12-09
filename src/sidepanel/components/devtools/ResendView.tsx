import { useSyncExternalStore } from 'react';
import { t } from '../../../lib/i18n';
import { RESEND_METHODS, strayCredentials } from '../../../lib/resend/request';
import type { ResendResult } from '../../../lib/resend/send';
import { resendStore } from '../../../lib/resend/store';
import { useCopy } from './shared';

/** Re-renders when the resend editor's state changes. */
function useResend() {
  return useSyncExternalStore(subscribeResend, readResend);
}
const subscribeResend = (onChange: () => void) => resendStore.subscribe(onChange);
const readResend = () => resendStore.state;

const kb = (bytes: number) => (bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`);

/** The answer to the last resend. */
function ResendResultView({ result }: { result: ResendResult }) {
  const copier = useCopy();
  return (
    <div className="resend-result" data-testid="resend-result">
      <div className="resend-status">
        <b className={result.status >= 400 ? 'bad-text' : ''} data-testid="resend-status">
          {result.status} {result.statusText}
        </b>
        <span className="small muted">
          {result.ms} ms · {kb(result.bytes)}
        </span>
        <span className="spacer" />
        <button className="ghost" data-testid="resend-copy" onClick={() => copier.copy(result.body, t('응답 본문을 복사했습니다', 'Response body copied'))}>
          {copier.note || t('본문 복사', 'Copy body')}
        </button>
      </div>
      {result.redirectTo && (
        <p className="hint small resend-redirect">
          <span className="ell" data-testid="resend-redirect-to">
            → {result.redirectTo}
          </span>
          <button className="link" data-testid="resend-use-redirect" onClick={() => resendStore.edit({ url: result.redirectTo })}>
            {t('이 주소로 채우기', 'Use this address')}
          </button>
        </p>
      )}
      <details className="resend-headers">
        <summary>{t(`응답 헤더 ${result.headers.length}개`, `${result.headers.length} response headers`)}</summary>
        <pre className="raw mono" data-testid="resend-response-headers">
          {result.headers.map(([k, v]) => `${k}: ${v}`).join('\n')}
        </pre>
      </details>
      {result.warning && (
        <p className="hint small warn" data-testid="resend-warning">
          {result.warning}
        </p>
      )}
      {result.bodyNote && <p className="hint small">{result.bodyNote}</p>}
      <pre className="raw mono" data-testid="resend-response-body">
        {result.body}
      </pre>
    </div>
  );
}

/** Resend: a request the user edits and sends again from the panel. Nothing here is reachable by the AI. */
export function ResendView() {
  const { draft, sending, result, error, notes, recordedUrl } = useResend();
  const stray = strayCredentials(draft, recordedUrl);
  const edit = resendStore.edit.bind(resendStore);

  return (
    <div className="resend" data-testid="resend">
      <div className="resend-form">
        <div className="row tight">
          <select value={draft.method} aria-label={t('메서드', 'Method')} data-testid="resend-method" onChange={(e) => edit({ method: e.target.value })}>
            {[...new Set([draft.method, ...RESEND_METHODS])].map((m) => (
              <option key={m}>{m}</option>
            ))}
          </select>
          <input className="mono" value={draft.url} placeholder="https://api.example.com/items" aria-label={t('주소', 'URL')} data-testid="resend-url" onChange={(e) => edit({ url: e.target.value })} />
        </div>
        <label className="field">
          <span>{t('헤더 (한 줄에 하나, 이름: 값)', 'Headers (one per line, Name: value)')}</span>
          <textarea className="mono" rows={5} spellCheck={false} value={draft.headers} data-testid="resend-headers" onChange={(e) => edit({ headers: e.target.value })} />
        </label>
        {stray.length > 0 && (
          <p className="hint small warn" data-testid="resend-stray" role="status">
            {t(
              `${stray.join(', ')} 값은 다른 사이트에서 기록된 것입니다. 지금 주소로 보내면 그 값이 이 사이트로 갑니다.`,
              `${stray.join(', ')} was recorded on another site. Sending now gives that value to this one.`,
            )}
          </p>
        )}
        <label className="field">
          <span>{t('본문', 'Body')}</span>
          <textarea className="mono" rows={3} spellCheck={false} value={draft.body} data-testid="resend-body" onChange={(e) => edit({ body: e.target.value })} />
        </label>
        <div className="row">
          {sending ? (
            <button className="danger" data-testid="resend-cancel" onClick={() => resendStore.cancel()}>
              {t('취소', 'Cancel')}
            </button>
          ) : (
            <button data-testid="resend-send" disabled={!draft.url.trim()} onClick={() => void resendStore.send()}>
              {t('보내기', 'Send')}
            </button>
          )}
          {sending && <span className="spinner" />}
          <span className="hint small grow">
            {t(
              '패널이 직접 보냅니다. 브라우저에 저장된 쿠키는 붙지 않고, 여기 적힌 그대로 나갑니다.',
              'The panel sends it itself. No cookie stored in the browser is added: it goes out as written here.',
            )}
          </span>
        </div>
        {error && (
          <p className="status bad" data-testid="resend-error" role="alert">
            {error}
          </p>
        )}
        {notes.map((n) => (
          <p key={n} className="hint small warn" data-testid="resend-note">
            {n}
          </p>
        ))}
      </div>
      {result ? (
        <ResendResultView result={result} />
      ) : (
        !sending &&
        !error && (
          <p className="hint center resend-empty">{t('네트워크 목록에서 요청을 고르고 "다시 보내기"를 누르거나, 주소를 직접 적어 보내세요.', 'Pick a request in the Network list and press "Resend", or write an address and send it.')}</p>
        )
      )}
    </div>
  );
}
