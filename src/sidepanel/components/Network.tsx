import { useEffect, useState } from 'react';
import { isControllableUrl } from '../../lib/browser/actions';
import { consoleLog } from '../../lib/browser/console';
import { debuggerManager } from '../../lib/browser/debugger';
import { networkLog, shortUrl, type NetEntry } from '../../lib/browser/network';
import { formatSize } from '../../lib/files/store';
import { t } from '../../lib/i18n';
import { useDebuggerAttached } from '../hooks';

type TypeFilter = 'all' | 'api' | 'doc' | 'other';

function useNetworkLog() {
  const [, force] = useState(0);
  useEffect(() => networkLog.subscribe(() => force((n) => n + 1)), []);
  useEffect(() => consoleLog.subscribe(() => force((n) => n + 1)), []);
  return networkLog;
}

function matchesType(e: NetEntry, f: TypeFilter) {
  if (f === 'all') return true;
  if (f === 'api') return e.resourceType === 'XHR' || e.resourceType === 'Fetch' || e.resourceType === 'EventSource' || e.resourceType === 'WebSocket';
  if (f === 'doc') return e.resourceType === 'Document';
  return !['XHR', 'Fetch', 'Document'].includes(e.resourceType);
}

function download(name: string, data: unknown) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function headerText(h?: Record<string, string>) {
  return Object.entries(h ?? {})
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');
}

function prettyBody(body?: string, mime?: string, base64?: boolean) {
  if (body == null) return '';
  if (base64) return `(binary, base64 ${body.length.toLocaleString()} chars)`;
  if (mime?.includes('json') || /^\s*[{[]/.test(body)) {
    try {
      return JSON.stringify(JSON.parse(body), null, 2);
    } catch {
      /* not JSON */
    }
  }
  return body;
}

export function toCurl(e: NetEntry) {
  const parts = [`curl ${shellQuote(e.url)}`];
  if (e.method !== 'GET') parts.push(`-X ${e.method}`);
  for (const [k, v] of Object.entries(e.requestHeaders)) {
    if (/^:/.test(k)) continue;
    parts.push(`-H ${shellQuote(`${k}: ${v}`)}`);
  }
  if (e.postData) parts.push(`--data-raw ${shellQuote(e.postData)}`);
  return parts.join(' \\\n  ');
}

function shellQuote(s: string) {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function Network({ target }: { target: chrome.tabs.Tab | null }) {
  const log = useNetworkLog();
  const attached = useDebuggerAttached(target?.id);
  const [filter, setFilter] = useState('');
  const [type, setType] = useState<TypeFilter>('api');
  const [onlyAgent, setOnlyAgent] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<'req' | 'res'>('req');
  const [err, setErr] = useState('');
  const [recording, setRecording] = useState(log.recording);
  const [showConsole, setShowConsole] = useState(false);
  const consoleRows = consoleLog.entries.filter((e) => !target?.id || e.tabId === target.id);

  // Recomputed on every log notification (entries mutate in place as responses arrive).
  const f = filter.toLowerCase();
  const rows = log.entries.filter(
    (e) =>
      matchesType(e, type) &&
      (!onlyAgent || e.actionId != null) &&
      (!f || e.url.toLowerCase().includes(f) || e.method.toLowerCase() === f || String(e.status) === f || (e.actionLabel ?? '').toLowerCase().includes(f)),
  );

  const sel = selected ? log.entries.find((e) => e.key === selected) : undefined;

  const start = async () => {
    setErr('');
    if (!target?.id) return;
    try {
      log.recording = true;
      setRecording(true);
      await debuggerManager.attach(target.id);
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  return (
    <div className="network">
      <div className="net-toolbar">
        {attached ? (
          <button
            className={recording ? 'rec on' : 'rec'}
            data-testid="net-toggle"
            onClick={() => {
              log.recording = !log.recording;
              setRecording(log.recording);
              setErr('');
            }}
          >
            {recording ? t('● 기록 중', '● Recording') : t('❚❚ 일시정지', '❚❚ Paused')}
          </button>
        ) : (
          <button data-testid="net-start" onClick={start} disabled={!isControllableUrl(target?.url)}>
            ● {t('이 탭 기록 시작', 'Start recording this tab')}
          </button>
        )}
        <button
          className="ghost"
          onClick={() => {
            log.clear();
            consoleLog.clear();
          }}
        >
          {t('지우기', 'Clear')}
        </button>
        <button className="ghost" data-testid="net-export" onClick={() => download(`browser-pilot-${Date.now()}.har`, log.toHAR(rows))}>
          {t('HAR 내보내기', 'Export HAR')}
        </button>
        {attached && target?.id && (
          <button className="ghost" onClick={() => debuggerManager.detach(target.id!)} title={t("크롬 상단 '디버깅 중' 표시줄 제거", "Remove Chrome's 'debugging' bar")}>
            {t('연결 해제', 'Detach')}
          </button>
        )}
      </div>
      <div className="net-filters">
        <input placeholder={t('필터 (URL, 메서드, 상태, 액션)', 'Filter (URL, method, status, action)')} value={filter} onChange={(e) => setFilter(e.target.value)} />
        <select value={type} onChange={(e) => setType(e.target.value as TypeFilter)} data-testid="net-type">
          <option value="api">XHR/Fetch</option>
          <option value="doc">{t('문서', 'Document')}</option>
          <option value="other">{t('기타', 'Other')}</option>
          <option value="all">{t('전체', 'All')}</option>
        </select>
        <label className="check">
          <input type="checkbox" checked={onlyAgent} onChange={(e) => setOnlyAgent(e.target.checked)} />
          {t('AI 액션만', 'AI actions only')}
        </label>
      </div>
      {err && <div className="attach-error">{err}</div>}
      {!attached && !log.entries.length && (
        <p className="hint">
          {t(
            'AI가 탭을 조작하면 자동으로 기록됩니다. 직접 기록하려면 "이 탭 기록 시작"을 누르세요. (기록 중에는 크롬 상단에 "디버깅 중" 표시줄이 나타납니다)',
            'Recording starts by itself when the AI operates the tab. To record on your own, press "Start recording this tab". (While recording, Chrome shows a "debugging" bar at the top.)',
          )}
        </p>
      )}
      <div className="net-table" data-testid="net-table">
        <table>
          <thead>
            <tr>
              <th>{t('액션', 'Action')}</th>
              <th>{t('메서드', 'Method')}</th>
              <th>{t('상태', 'Status')}</th>
              <th>URL</th>
              <th>{t('크기', 'Size')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((e) => (
              <tr
                key={e.key}
                className={`${e.key === selected ? 'sel' : ''} ${e.failed || (e.status ?? 0) >= 400 ? 'bad' : ''}`}
                onClick={() => setSelected(e.key)}
                data-testid="net-row"
              >
                <td className="act" title={e.actionLabel}>
                  {e.actionLabel ?? '—'}
                </td>
                <td>{e.method}</td>
                <td>{e.failed ? 'ERR' : e.status ?? '…'}</td>
                <td className="url" title={e.url}>
                  {shortUrl(e.url, 70)}
                </td>
                <td>{formatSize(e.encodedSize)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length && log.entries.length > 0 && <p className="hint">{t('필터에 맞는 요청이 없습니다.', 'No requests match the filter.')}</p>}
      </div>
      {consoleRows.length > 0 && (
        <div className="console" data-testid="console-log">
          <button className="ghost console-toggle" onClick={() => setShowConsole(!showConsole)}>
            {showConsole ? '▾' : '▸'} {t(`페이지 콘솔 오류 ${consoleRows.length}건`, `${consoleRows.length} page console error${consoleRows.length === 1 ? '' : 's'}`)}
          </button>
          {showConsole && (
            <ul>
              {consoleRows.slice(-60).map((e) => (
                <li key={e.id} className={e.level} data-testid="console-row">
                  {e.actionLabel ? <span className="act">[{e.actionLabel}] </span> : null}
                  {e.text}
                  {e.url ? <small className="muted"> ({shortUrl(e.url, 40)}{e.line ? `:${e.line}` : ''})</small> : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {sel && (
        <div className="net-detail" data-testid="net-detail">
          <div className="detail-tabs">
            <button className={detailTab === 'req' ? 'active' : ''} onClick={() => setDetailTab('req')}>
              {t('요청', 'Request')}
            </button>
            <button className={detailTab === 'res' ? 'active' : ''} onClick={() => setDetailTab('res')}>
              {t('응답', 'Response')}
            </button>
            <span className="spacer" />
            <button className="ghost" onClick={() => navigator.clipboard.writeText(toCurl(sel))}>
              {t('cURL 복사', 'Copy as cURL')}
            </button>
            <button className="ghost" onClick={() => setSelected(null)}>
              ×
            </button>
          </div>
          {detailTab === 'req' ? (
            <pre data-testid="net-request">
              {`${sel.method} ${sel.url}\n${headerText(sel.requestHeaders)}${sel.postData ? `\n\n${prettyBody(sel.postData, sel.requestHeaders['Content-Type'] ?? sel.requestHeaders['content-type'])}` : ''}`}
            </pre>
          ) : (
            <pre data-testid="net-response">
              {sel.failed
                ? `${t('실패', 'Failed')}: ${sel.errorText}`
                : `${sel.status ?? '…'} ${sel.statusText ?? ''}\n${headerText(sel.responseHeaders)}\n\n${
                    prettyBody(sel.responseBody, sel.mimeType, sel.responseBodyBase64) || sel.bodyNote || ''
                  }`}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
