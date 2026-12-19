import { useState } from 'react';
import { isControllableUrl } from '../../../lib/browser/actions';
import { consoleLog } from '../../../lib/browser/console';
import { debuggerManager } from '../../../lib/browser/debugger';
import { formatBytes, formatDuration, formatEntries, groupByAction, maskEntry, pathOf, requestText, responseText, type CopyFormat } from '../../../lib/browser/net-copy';
import { networkLog, type NetEntry } from '../../../lib/browser/network';
import { t } from '../../../lib/i18n';
import { framesText, readFrameArgs } from '../../../lib/recon/frames';
import { useDebuggerAttached } from '../../hooks';
import { FixedHeadersBar, FixedHeadersPanel, useFixedHeaders } from './FixedHeaders';
import { MaskToggle, saveFile, useCopy } from './shared';

const TYPE_FILTERS = ['api', 'doc', 'other', 'fail', 'all'] as const;
type TypeFilter = (typeof TYPE_FILTERS)[number];

const API_TYPES = ['XHR', 'Fetch', 'EventSource', 'WebSocket'];

function isBad(e: NetEntry): boolean {
  return !!e.failed || (e.status ?? 0) >= 400;
}

function matchesType(e: NetEntry, f: TypeFilter): boolean {
  if (f === 'all') return true;
  if (f === 'fail') return isBad(e);
  if (f === 'api') return API_TYPES.includes(e.resourceType);
  if (f === 'doc') return e.resourceType === 'Document';
  return !['XHR', 'Fetch', 'Document'].includes(e.resourceType);
}

function matchesText(e: NetEntry, f: string): boolean {
  return !f || e.url.toLowerCase().includes(f) || e.method.toLowerCase() === f || String(e.status) === f || (e.actionLabel ?? '').toLowerCase().includes(f);
}

function hostOf(url?: string): string {
  try {
    return url ? new URL(url).host : '';
  } catch {
    return '';
  }
}

const copyFormats = (): { key: CopyFormat; label: string }[] => [
  { key: 'summary', label: t('요약 텍스트', 'Summary') },
  { key: 'curl', label: 'cURL' },
  { key: 'raw', label: t('요청+응답 원문', 'Raw request + response') },
  { key: 'har', label: 'HAR' },
];

interface NetworkViewProps {
  target: chrome.tabs.Tab | null;
  /** Requests kept from an automation case; shown in place of the live log, without the recording controls. */
  saved?: NetEntry[];
  /** Whether the list is cut into the AI actions that caused the requests. */
  grouped: boolean;
  onGroupedChange: (grouped: boolean) => void;
  /** Whether copies and saved files hide credentials. */
  mask: boolean;
  onMaskChange: (mask: boolean) => void;
  /** Opens this request in the resend editor. */
  onResend: (entry: NetEntry) => void;
  /** Sites whose values HAR files keep as recorded (Settings → rawRequestSites). */
  rawSites: readonly string[];
}

export function NetworkView({ target, saved, grouped, onGroupedChange, mask, onMaskChange, onResend, rawSites }: NetworkViewProps) {
  const log = networkLog;
  const attached = useDebuggerAttached(target?.id);
  const [filter, setFilter] = useState('');
  const [type, setType] = useState<TypeFilter>('all');
  const [onlyAgent, setOnlyAgent] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<'req' | 'res' | 'frames'>('req');
  const [err, setErr] = useState('');
  const [recording, setRecording] = useState(log.recording);
  const [panel, setPanel] = useState<'copy' | 'more' | 'headers' | null>(null);
  const fixed = useFixedHeaders();
  const [scope, setScope] = useState<'all' | 'selected'>('all');
  const copier = useCopy();

  const f = filter.trim().toLowerCase();
  const all = saved ?? log.entries;
  const rows = all.filter((e) => matchesType(e, type) && (!onlyAgent || e.actionId != null) && matchesText(e, f));
  const sel = selected ? all.find((e) => e.key === selected) : undefined;
  // WebSocket and server-sent event frames of the selected request (live log only).
  const socket = sel && !saved ? networkLog.frames.byRequest(sel.requestId) : undefined;
  const pageHost = hostOf(saved ? saved.find((e) => e.resourceType === 'Document')?.url ?? saved[0]?.url : target?.url);
  const copyTargets = sel && scope === 'selected' ? [sel] : rows;

  const start = async () => {
    setErr('');
    if (!target?.id) return;
    try {
      log.recording = true;
      setRecording(true);
      await debuggerManager.attach(target.id);
      // The user started recording this tab: it stays attached until they remove the bar themselves.
      debuggerManager.keep(target.id, 'network-view', true);
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const toggleRecording = () => {
    log.recording = !log.recording;
    setRecording(log.recording);
    setErr('');
  };

  const copyAs = (format: CopyFormat, label: string) =>
    copier.copy(formatEntries(copyTargets, format, { mask, rawSites }), t(`요청 ${copyTargets.length}개를 복사했습니다 (${label})`, `Copied ${copyTargets.length} request${copyTargets.length === 1 ? '' : 's'} (${label})`));

  const row = (e: NetEntry) => {
    const { host, path } = pathOf(e.url, pageHost);
    return (
      <button
        key={e.key}
        className={`g-row mono${e.key === selected ? ' sel' : ''}${isBad(e) ? ' bad' : ''}${!grouped && e.actionId != null ? ' ai' : ''}`}
        onClick={() => setSelected(e.key)}
        aria-current={e.key === selected ? 'true' : undefined}
        data-testid="net-row"
        title={`${e.url}${e.actionLabel ? `\n${e.actionLabel}` : ''}`}
      >
        <span>{e.method}</span>
        <span className="num">{e.failed ? 'ERR' : e.status ?? '…'}</span>
        <span className="ell">
          {host && <span className="host">{host}</span>}
          {path}
        </span>
        <span className="ell muted" data-testid="net-kind" title={e.resourceType}>{e.resourceType}</span>
        <span className="r num muted">{formatBytes(e.encodedSize)}</span>
        <span className="r num muted">{formatDuration(e)}</span>
      </button>
    );
  };

  return (
    <div className="network">
      <div className="n-tools">
        {saved ? null : attached ? (
          <button
            className={recording ? 'rec on' : 'rec'}
            data-testid="net-toggle"
            onClick={toggleRecording}
            aria-label={recording ? t('기록 중, 눌러서 일시정지', 'Recording; press to pause') : t('일시정지됨, 눌러서 기록', 'Paused; press to record')}
            title={recording ? t('기록 중 (누르면 일시정지)', 'Recording (press to pause)') : t('일시정지됨 (누르면 기록)', 'Paused (press to record)')}
          >
            {recording ? '●' : '❚❚'}
          </button>
        ) : (
          <button className="rec start" data-testid="net-start" aria-label={t('기록 시작', 'Start recording')} onClick={start} disabled={!isControllableUrl(target?.url)} title={t('이 탭 기록 시작 (크롬 상단에 "디버깅 중" 표시줄이 나타납니다)', 'Start recording this tab (Chrome shows a "debugging" bar at the top)')}>
            ●
          </button>
        )}
        <input className="grow mono" placeholder={t('주소·메서드·상태 필터', 'Filter: URL, method, status')} aria-label={t('필터', 'Filter')} value={filter} onChange={(e) => setFilter(e.target.value)} data-testid="net-filter" />
        <select
          value={type}
          aria-label={t('종류', 'Type')}
          data-testid="net-type"
          onChange={(e) => {
            const next = TYPE_FILTERS.find((k) => k === e.target.value);
            if (next) setType(next);
          }}
        >
          <option value="api">XHR</option>
          <option value="doc">{t('문서', 'Doc')}</option>
          <option value="other">{t('기타', 'Other')}</option>
          <option value="fail">{t('실패', 'Failed')}</option>
          <option value="all">{t('전체', 'All')}</option>
        </select>
        <button className={`ghost${onlyAgent ? ' active-btn' : ''}`} aria-pressed={onlyAgent} onClick={() => setOnlyAgent(!onlyAgent)} title={t('AI 동작이 일으킨 요청만', 'Only requests caused by AI actions')} aria-label={t('AI 동작이 일으킨 요청만', 'Only requests caused by AI actions')} data-testid="net-ai-only">
          AI
        </button>
        <button className={`ghost${panel === 'copy' ? ' active-btn' : ''}`} aria-expanded={panel === 'copy'} onClick={() => setPanel(panel === 'copy' ? null : 'copy')} data-testid="net-copy">
          {t('복사', 'Copy')}
        </button>
        <button className={`ghost${panel === 'more' ? ' active-btn' : ''}`} aria-expanded={panel === 'more'} aria-label={saved ? t('표시 방식', 'Display') : t('표시 방식, 지우기, 연결 해제', 'Display, clear, detach')} onClick={() => setPanel(panel === 'more' ? null : 'more')} data-testid="net-more">
          ⋯
        </button>
      </div>

      {panel === 'copy' && (
        <div className="n-panel" data-testid="net-copy-panel">
          <div className="n-panel-row">
            {sel ? (
              <div className="seg n-scope">
                <button className={scope === 'all' ? 'on' : ''} onClick={() => setScope('all')} data-testid="net-copy-all">
                  {t(`보이는 ${rows.length}개 전부`, `All ${rows.length} shown`)}
                </button>
                <button className={scope === 'selected' ? 'on' : ''} onClick={() => setScope('selected')} data-testid="net-copy-selected">
                  {t('고른 줄 1개', 'Selected row')}
                </button>
              </div>
            ) : (
              <span className="small grow">{t(`지금 보이는 요청 ${rows.length}개를 복사합니다`, `Copies the ${rows.length} request${rows.length === 1 ? '' : 's'} shown`)}</span>
            )}
            <MaskToggle mask={mask} onChange={onMaskChange} testId="net-mask" />
          </div>
          <div className="n-panel-row">
            {copyFormats().map((fmt) => (
              <button key={fmt.key} className="ghost" disabled={!copyTargets.length} onClick={() => copyAs(fmt.key, fmt.label)} data-testid={`net-copy-${fmt.key}`}>
                {fmt.label}
              </button>
            ))}
            <span className="spacer" />
            <button className="link small" disabled={!copyTargets.length} data-testid="net-export" onClick={() => saveFile(`palinurus-${Date.now()}.har`, formatEntries(copyTargets, 'har', { mask, rawSites }), 'application/json')}>
              {t('HAR 내보내기', 'Export HAR')}
            </button>
          </div>
          <div className={`n-status small ${copier.failed ? 'bad' : 'muted'}`} data-testid="net-copy-note" role="status">
            {copier.note}
          </div>
        </div>
      )}

      {panel === 'more' && (
        <div className="n-panel" data-testid="net-more-panel">
          <label className="check">
            <input type="checkbox" checked={grouped} onChange={(e) => onGroupedChange(e.target.checked)} data-testid="net-grouped" />
            <span className="check-text">{t('AI 동작별로 묶어 보기', 'Group by AI action')}</span>
          </label>
          <div className="n-panel-row" hidden={!!saved}>
            <button className="ghost" onClick={() => setPanel('headers')} data-testid="net-fixed-headers">
              {t('고정 헤더…', 'Fixed headers…')}
            </button>
            <button
              className="ghost"
              data-testid="net-clear"
              onClick={() => {
                log.clear();
                consoleLog.clear();
                setSelected(null);
              }}
            >
              {t('기록 지우기', 'Clear the log')}
            </button>
            {attached && target?.id != null && (
              <button className="ghost" onClick={() => debuggerManager.detach(target.id!)} title={t("크롬 상단 '디버깅 중' 표시줄 제거", "Remove Chrome's 'debugging' bar")}>
                {t('연결 해제', 'Detach')}
              </button>
            )}
          </div>
        </div>
      )}

      {panel === 'headers' && (
        <div className="n-panel">
          <FixedHeadersPanel stored={fixed.stored} store={fixed.store} pageHost={hostOf(target?.url) ?? ''} />
        </div>
      )}
      {!saved && <FixedHeadersBar stored={fixed.stored} onEdit={() => setPanel('headers')} onOff={() => fixed.store({ ...fixed.stored, enabled: false }).catch((e: unknown) => setErr(e instanceof Error ? e.message : String(e)))} />}

      {err && <div className="attach-error">{err}</div>}

      <div className="grid" data-testid="net-table">
        <div className="g-head">
          <span>{t('메서드', 'Method')}</span>
          <span>{t('상태', 'Status')}</span>
          <span className="ell">
            {t('경로', 'Path')}
            {pageHost ? ` · ${pageHost}` : ''}
          </span>
          <span>{t('유형', 'Type')}</span>
          <span className="r">{t('크기', 'Size')}</span>
          <span className="r">{t('시간', 'Time')}</span>
        </div>
        {grouped
          ? groupByAction(rows).map((g) => (
              <div key={g.entries[0].key} role="group" aria-label={g.label ?? t('페이지가 보낸 요청', 'Requests the page made')}>
                <div className={`g-act${g.label ? '' : ' page'}`} data-testid="net-action">
                  <span className="ell">{g.label ? `▸ ${g.label}` : t('페이지가 보낸 요청', 'Requests the page made')}</span>
                  <span className="num">{g.entries.length}</span>
                </div>
                {g.entries.map(row)}
              </div>
            ))
          : rows.map(row)}
        {!rows.length && (!!all.length || !!saved) && (
          <p className="g-empty">{t('필터에 맞는 요청이 없습니다.', 'No requests match the filter.')}</p>
        )}
      </div>

      {sel && (
        <div className="detail" data-testid="net-detail">
          <div className="d-tabs">
            <button className={`dt${detailTab === 'req' ? ' on' : ''}`} aria-pressed={detailTab === 'req'} onClick={() => setDetailTab('req')}>
              {t('요청', 'Request')}
            </button>
            <button className={`dt${detailTab === 'res' ? ' on' : ''}`} aria-pressed={detailTab === 'res'} onClick={() => setDetailTab('res')}>
              {t('응답', 'Response')}
            </button>
            {socket && (
              <button className={`dt${detailTab === 'frames' ? ' on' : ''}`} aria-pressed={detailTab === 'frames'} onClick={() => setDetailTab('frames')} data-testid="net-frames-tab">
                {t(`프레임 ${socket.sent + socket.received}`, `Frames ${socket.sent + socket.received}`)}
              </button>
            )}
            {sel.actionLabel && <span className="small muted ell grow d-act">{sel.actionLabel}</span>}
            <span className="spacer" />
            <button className="dt" onClick={() => onResend(sel)} data-testid="net-resend" title={t('이 요청을 고쳐서 다시 보내기', 'Edit this request and send it again')}>
              {t('다시 보내기', 'Resend')}
            </button>
            <button className="dt" onClick={() => setSelected(null)} aria-label={t('닫기', 'Close')}>
              ✕
            </button>
          </div>
          {sel.initiator?.length ? (
            <details className="net-origin" key={sel.key} data-testid="net-origin">
              <summary>{t('출처', 'Initiator')} · {sel.initiator[0]}</summary>
              <ol>{sel.initiator.map((label, i) => <li className="mono" key={i}>{label}</li>)}</ol>
            </details>
          ) : null}
          {detailTab === 'frames' && socket ? (
            <pre className="raw mono" data-testid="net-frames">
              {framesText(socket, readFrameArgs({ limit: 200, max_chars: 4000, offset: Math.max(0, socket.frames.length - 200) }), { rawSites: [], userUnmasked: !mask })}
            </pre>
          ) : detailTab === 'req' ? (
            <pre className="raw mono" data-testid="net-request">
              {requestText(sel)}
            </pre>
          ) : (
            <pre className="raw mono" data-testid="net-response">
              {responseText(sel)}
            </pre>
          )}
          <div className="d-foot">
            <span className="small muted">{copier.note && panel !== 'copy' ? copier.note : t('복사', 'Copy')}</span>
            <button className="ghost" onClick={() => copier.copy((mask ? maskEntry(sel) : sel).url, t('주소를 복사했습니다', 'URL copied'))} data-testid="net-copy-url">
              {t('주소', 'URL')}
            </button>
            <button className="ghost" onClick={() => copier.copy(formatEntries([sel], 'curl', { mask }), t('cURL을 복사했습니다', 'cURL copied'))} data-testid="net-copy-one-curl">
              cURL
            </button>
            <button className="ghost" onClick={() => copier.copy(formatEntries([sel], 'raw', { mask }), t('원문을 복사했습니다', 'Raw text copied'))} data-testid="net-copy-one-raw">
              {t('원문', 'Raw')}
            </button>
            <span className="spacer" />
            <MaskToggle mask={mask} onChange={onMaskChange} />
          </div>
        </div>
      )}
    </div>
  );
}
