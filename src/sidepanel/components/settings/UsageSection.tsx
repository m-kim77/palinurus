import { useEffect, useState } from 'react';
import { t } from '../../../lib/i18n';
import { aggregateUsage, usageToCsv } from '../../../lib/usage/aggregate';
import { clearUsageRecords, loadUsageRecords, USAGE_STORAGE_KEY, type RunRecord, type RunSource } from '../../../lib/usage/store';
import { downloadText } from '../chatItems';
import { Info } from './Info';

const fmtTokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

export function UsageSection() {
  const [records, setRecords] = useState<RunRecord[]>([]);
  const [source, setSource] = useState<'all' | RunSource>('all');
  const [confirmClear, setConfirmClear] = useState(false);

  useEffect(() => {
    let alive = true;
    const refresh = () => {
      loadUsageRecords()
        .then((rs) => alive && setRecords(rs))
        .catch(() => {});
    };
    refresh();
    const onChange = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'local' && changes[USAGE_STORAGE_KEY]) refresh();
    };
    chrome.storage.onChanged.addListener(onChange);
    return () => {
      alive = false;
      chrome.storage.onChanged.removeListener(onChange);
    };
  }, []);

  const summary = aggregateUsage(records, { source });
  const maxAvgTokens = Math.max(1, ...summary.rows.map((r) => r.avgTokens ?? r.avgEstimatedTokens ?? 0));

  return (
    <section id="set-usage" data-testid="settings-usage">
      <h3>
        {t('사용량 대시보드', 'Usage dashboard')}
        <Info>
          {t(
            '모델·생각 깊이별 완료율, 평균 토큰, 단계 수, 속도를 비교합니다. URL·프롬프트·페이지 내용은 저장하지 않으며 모든 기록은 이 브라우저에만 보관됩니다(최대 2,000건).',
            'Compare completion rate, average tokens, tool steps and speed across models and thinking levels. URLs, prompts and page content are never stored; all metrics stay local in this browser (latest 2,000 runs).',
          )}
        </Info>
      </h3>

      <div className="row usage-controls">
        {(['all', 'chat', 'automation', 'delegate'] as const).map((s) => (
          <button key={s} className={`chip-btn${source === s ? ' active' : ''}`} data-testid={`usage-filter-${s}`} onClick={() => setSource(s)}>
            {s === 'all' ? t('전체', 'All') : s === 'chat' ? t('채팅', 'Chat') : s === 'automation' ? t('자동화', 'Automation') : t('위임', 'Delegated')}
          </button>
        ))}
        <span className="spacer" />
        <button
          className="ghost"
          data-testid="usage-export-csv"
          disabled={!records.length}
          onClick={() => downloadText(`palinurus-usage-${new Date().toISOString().slice(0, 10)}.csv`, '\ufeff' + usageToCsv(records), 'text/csv;charset=utf-8')}
        >
          {t('CSV 내보내기', 'Export CSV')}
        </button>
        {confirmClear ? (
          <>
            <button
              className="danger"
              data-testid="usage-clear-confirm"
              onClick={async () => {
                await clearUsageRecords();
                setRecords([]);
                setConfirmClear(false);
              }}
            >
              {t('정말 지우기', 'Confirm clear')}
            </button>
            <button className="ghost" onClick={() => setConfirmClear(false)}>
              {t('취소', 'Cancel')}
            </button>
          </>
        ) : (
          <button className="ghost" data-testid="usage-clear" disabled={!records.length} onClick={() => setConfirmClear(true)}>
            {t('기록 지우기', 'Clear')}
          </button>
        )}
      </div>

      {!summary.totalRuns ? (
        <div className="card hint small" data-testid="usage-empty">
          {t('아직 기록된 실행이 없습니다. 채팅이나 자동화를 실행하면 여기에 통계가 쌓입니다.', 'No runs recorded yet. Run a chat or automation to collect local metrics.')}
        </div>
      ) : (
        <>
          <div className="usage-kpis" data-testid="usage-kpis">
            <div className="card usage-kpi">
              <small className="muted">{t('총 실행', 'Runs')}</small>
              <b>{summary.totalRuns.toLocaleString()}</b>
            </div>
            <div className="card usage-kpi">
              <small className="muted">{t('누적 토큰', 'Total tokens')}</small>
              <b>{fmtTokens(summary.totalTokens)}</b>
            </div>
            <div className="card usage-kpi">
              <small className="muted">{t('완료(모델 종료)', 'Finished')}</small>
              <b>{summary.overallCompletionRate != null ? `${summary.overallCompletionRate}%` : '—'}</b>
            </div>
            <div className="card usage-kpi">
              <small className="muted">{t('성공률(👍·자동화)', 'Success (👍·auto)')}</small>
              <b>{summary.overallSuccessRate != null ? `${summary.overallSuccessRate}%` : '—'}</b>
            </div>
          </div>

          {source === 'all' && (
            <p className="hint small" data-testid="usage-by-source">
              {(['chat', 'automation', 'delegate'] as const)
                .map((s) => {
                  const b = summary.bySource[s];
                  const name = s === 'chat' ? t('채팅', 'Chat') : s === 'automation' ? t('자동화', 'Automation') : t('위임', 'Delegated');
                  return `${name}: ${t(`${b.runs}회`, `${b.runs} ${b.runs === 1 ? 'run' : 'runs'}`)} · ${fmtTokens(b.promptTokens + b.outputTokens)} tok`;
                })
                .join('  |  ')}
            </p>
          )}

          <div className="usage-table-wrap">
            <table className="usage-table" data-testid="usage-table">
              <thead>
                <tr>
                  <th>{t('모델 × 생각', 'Model × thinking')}</th>
                  <th>{t('실행', 'Runs')}</th>
                  <th>{t('완료(모델 종료)', 'Finished')}</th>
                  <th>{t('성공률', 'Success')}</th>
                  <th>{t('평균 토큰', 'Avg tok')}</th>
                  <th>{t('시간·단계·속도', 'Time / steps / speed')}</th>
                </tr>
              </thead>
              <tbody>
                {summary.rows.map((row) => (
                  <tr key={row.key} data-testid="usage-row">
                    <td>
                      <div className="usage-model">{row.model}</div>
                      <small className="muted">
                        <span className="tag">{row.providerKind}</span> <span className="tag">{row.thinking}</span>
                        {row.thumbsUpRate != null && ` · 👍 ${row.thumbsUpRate}% (${row.ratedUp}/${row.ratedUp + row.ratedDown})`}
                      </small>
                    </td>
                    <td>{row.runs}</td>
                    <td>
                      <div className="usage-metric">{row.completionRate != null ? `${row.completionRate}%` : '—'}</div>
                      <div className="usage-bar" aria-hidden="true">
                        <div className="usage-bar-fill ok" style={{ width: `${row.completionRate ?? 0}%` }} />
                      </div>
                    </td>
                    <td>
                      <div className="usage-metric">
                        {row.successRate != null ? `${row.successRate}%` : '—'}
                      </div>
                      <div className="usage-bar" aria-hidden="true">
                        <div className="usage-bar-fill ok" style={{ width: `${row.successRate ?? 0}%` }} />
                      </div>
                    </td>
                    <td>
                      <div className="usage-metric">
                        {row.avgTokens != null
                          ? fmtTokens(row.avgTokens)
                          : row.avgEstimatedTokens != null
                            ? `≈${fmtTokens(row.avgEstimatedTokens)}`
                            : '—'}
                      </div>
                      <div className="usage-bar" aria-hidden="true">
                        <div
                          className="usage-bar-fill"
                          style={{
                            width: `${Math.min(100, Math.round(((row.avgTokens ?? row.avgEstimatedTokens ?? 0) / maxAvgTokens) * 100))}%`,
                          }}
                        />
                      </div>
                    </td>
                    <td className="small muted">
                      {(row.avgMs / 1000).toFixed(1)}s · {row.avgToolCalls}
                      {t('단계', 'st')}
                      {row.avgTokPerSec != null
                        ? ` · ${row.avgTokPerSec} tok/s`
                        : row.avgEstimatedTokPerSec != null
                          ? ` · ≈${row.avgEstimatedTokPerSec} tok/s`
                          : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}
