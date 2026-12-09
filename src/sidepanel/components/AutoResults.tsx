import { useState } from 'react';
import { shownText, statusLabel, summarize, type CaseResult } from '../../lib/agent/batch';
import type { RunMeta, SuiteRun } from '../../lib/agent/suites';
import { t } from '../../lib/i18n';

/** How many of a running case's steps stay on screen: the newest ones. */
const LIVE_STEPS = 4;
/** How long the copy button keeps saying what happened. */
const COPIED_MS = 1500;

/** Shows a data-URL image in a tab (top-level data: URLs are blocked, blob: URLs are not). */
function openImage(dataUrl: string): void {
  fetch(dataUrl)
    .then((r) => r.blob())
    .then((b) => {
      const url = URL.createObjectURL(b);
      window.open(url, '_blank');
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    })
    .catch(() => {});
}

/** Status of the same case (same text) in an earlier run, when it differs. */
export function previousStatus(r: CaseResult, prev?: SuiteRun): CaseResult['status'] | undefined {
  const p = prev?.results.find((x) => x.text === r.text);
  if (!p || p.status === r.status || !['pass', 'fail'].includes(p.status) || !['pass', 'fail'].includes(r.status)) return undefined;
  return p.status;
}

/** One sentence for a run: how many of the cases passed, and what happened to the rest. */
export function summarySentence(results: CaseResult[]): string {
  const s = summarize(results);
  const running = results.some((r) => r.status === 'running');
  const ko = [`${s.total}개 중 ${s.pass}개 통과`];
  const en = [`${s.pass} of ${s.total} passed`];
  if (s.fail) {
    ko.push(`${s.fail}개 실패`);
    en.push(`${s.fail} failed`);
  }
  if (s.error) {
    ko.push(`${s.error}개 오류·판정 없음`);
    en.push(`${s.error} error or no verdict`);
  }
  if (s.stopped) {
    ko.push(`${s.stopped}개 실행 안 함`);
    en.push(`${s.stopped} not run`);
  }
  if (s.skipped) {
    ko.push(`${s.skipped}개 건너뜀`);
    en.push(`${s.skipped} skipped`);
  }
  return t(`${running ? '실행 중 · ' : ''}${ko.join(', ')}`, `${running ? 'Running · ' : ''}${en.join(', ')}`);
}

export interface ResultExports {
  copyMarkdown: () => Promise<void>;
  markdown: () => void;
  html: () => void;
  json: () => void;
  playwright: () => void;
}

interface AutoResultsProps {
  results: CaseResult[];
  meta?: RunMeta;
  history: SuiteRun[];
  /** Index into `history` of the run on screen, or null for the latest one. */
  viewing: number | null;
  onView: (index: number | null) => void;
  /** The run the one on screen is compared with. */
  compareWith?: SuiteRun;
  running: boolean;
  busy: boolean;
  /** Whether this result's case is still in the list as it was run (so it can be run again alone). */
  canRerun: (r: CaseResult) => boolean;
  onRerun: (r: CaseResult) => void;
  onViewRequests: (id: string) => void;
  exports: ResultExports;
}

export function AutoResults({ results, meta, history, viewing, onView, compareWith, running, busy, canRerun, onRerun, onViewRequests, exports }: AutoResultsProps) {
  const [open, setOpen] = useState<string | null>(null);
  const [copied, setCopied] = useState<'no' | 'yes' | 'failed'>('no');

  if (!results.length) {
    return (
      <div className="auto-empty" data-testid="auto-empty">
        <b>{t('아직 실행한 결과가 없습니다', 'No results yet')}</b>
        <span className="muted small">{t('케이스를 적고 아래의 실행을 누르면 여기에 한 줄씩 쌓입니다.', 'Write cases and press Run below: the results line up here.')}</span>
      </div>
    );
  }

  const sum = summarize(results);
  const share = (n: number) => `${sum.total ? (n / sum.total) * 100 : 0}%`;
  const changed = !!compareWith && results.some((r) => previousStatus(r, compareWith));

  return (
    <>
      <div className="auto-summary" data-testid="auto-summary">
        <div className="big">{summarySentence(results)}</div>
        <div className="muted small">
          {meta?.model}
          {meta?.startedAt ? ` · ${new Date(meta.startedAt).toLocaleString()}` : ''}
          {changed ? ` · ${t('지난 실행과 달라진 케이스가 있습니다', 'some cases differ from the previous run')}` : ''}
        </div>
        <div className="meter" aria-hidden="true">
          <i className="g" style={{ width: share(sum.pass) }} />
          <i className="r" style={{ width: share(sum.fail + sum.error) }} />
        </div>
      </div>
      {!running && (
        <div className="auto-tools">
          {history.length > 0 && (
            <select data-testid="auto-history" value={viewing ?? 'live'} onChange={(e) => onView(e.target.value === 'live' ? null : Number(e.target.value))} title={t('이전 실행 결과 보기', 'View earlier runs')}>
              <option value="live">{t('최근 실행', 'Latest run')}</option>
              {history.map((h, i) => {
                const s = summarize(h.results);
                return (
                  <option key={h.meta.startedAt} value={i}>
                    {new Date(h.meta.startedAt).toLocaleString()} · {t(`통과 ${s.pass} / 실패 ${s.fail}`, `passed ${s.pass} / failed ${s.fail}`)}
                  </option>
                );
              })}
            </select>
          )}
          <span className="spacer" />
          <button
            className="link"
            data-testid="auto-copy"
            onClick={async () => {
              try {
                await exports.copyMarkdown();
                setCopied('yes');
              } catch {
                // The browser refused the clipboard (no focus, or permission denied): say so on the button.
                setCopied('failed');
              }
              setTimeout(() => setCopied('no'), COPIED_MS);
            }}
          >
            {copied === 'yes' ? t('복사됨', 'Copied') : copied === 'failed' ? t('복사 실패', 'Copy failed') : t('복사', 'Copy')}
          </button>
          <button className="link" onClick={exports.markdown}>
            .md
          </button>
          <button className="link" data-testid="auto-html" title={t('스크린샷이 포함된 보고서 한 파일', 'One-file report with screenshots')} onClick={exports.html}>
            .html
          </button>
          <button className="link" onClick={exports.json}>
            .json
          </button>
          <button className="link" data-testid="auto-playwright" title={t('모델이 수행한 동작을 Playwright 테스트 코드로 저장 (모델 없이 CI에서 재실행)', 'Save what the model did as a Playwright test (replay in CI without a model)')} onClick={exports.playwright}>
            Playwright
          </button>
        </div>
      )}
      <div className="auto-results">
        {results.map((r, i) => {
          const was = previousStatus(r, compareWith);
          const bad = r.status === 'fail' || r.status === 'error';
          const message = r.verdict || r.error || (r.status === 'unknown' ? t('모델이 "결과: PASS/FAIL" 줄을 적지 않았습니다. 답변을 펼쳐서 확인하세요.', 'The model did not write a "Result: PASS/FAIL" line. Expand the answer to check.') : '');
          const isOpen = open === r.id && r.status !== 'running';
          const hasSub = r.status === 'running' ? r.tools.length > 0 : !!r.requestsId || !!message || !!r.screenshot || r.netErrors.length > 0 || r.jsErrors.length > 0 || r.tools.length > 0 || !!r.answer;
          return (
            <div key={r.id} className={`t-case ${r.status}`} data-testid="auto-case" data-status={r.status}>
              <div className="t-row">
                <button className="t-main" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : r.id)}>
                  <span className={`mark ${r.status}`} data-testid="auto-status" title={statusLabel(r.status)}>
                    {r.status === 'running' && <span className="spinner" aria-hidden="true" />}
                    <span className="sr-only">{statusLabel(r.status)}</span>
                  </span>
                  <span className="name">
                    {i + 1}. {r.title}
                    {was && (
                      <span className="was" data-testid="auto-changed" title={t('이전 실행과 결과가 다릅니다', 'Differs from the previous run')}>
                        {was === 'pass' ? t('지난번엔 통과', 'passed last time') : t('지난번엔 실패', 'failed last time')}
                      </span>
                    )}
                    {r.replayed && (
                      <span className="tag" data-testid="auto-replayed" title={t('LLM 없이 저장된 단계를 재실행했습니다', 'Replayed saved steps without LLM')}>
                        {t('모델 없이', 'no model')}
                      </span>
                    )}
                    {!r.replayed && r.replayFallback && (
                      <span className="tag" data-testid="auto-fallback" title={r.replayFallback}>
                        {t('모델로 다시', 'model fallback')}
                      </span>
                    )}
                  </span>
                </button>
                <span className="muted small num">
                  {r.status === 'pending' || r.status === 'stopped' || r.status === 'skipped' ? statusLabel(r.status) : r.steps ? t(`${r.steps}단계`, `${r.steps} steps`) : ''}
                </span>
                <span className="muted small num">{r.secs ? `${r.secs}s` : ''}</span>
                {!running && viewing == null && r.status !== 'pending' && canRerun(r) ? (
                  <button className="rerun" data-testid="auto-rerun" onClick={() => onRerun(r)} disabled={busy} title={t('이 케이스만 다시 실행', 'Rerun this case only')} aria-label={t('이 케이스만 다시 실행', 'Rerun this case only')}>
                    ↻
                  </button>
                ) : (
                  <span />
                )}
              </div>
              {hasSub && (
                <div className="t-sub">
                  {r.status === 'running' ? (
                    <ol className="live-steps" data-testid="auto-live-steps">
                      {r.tools.length > LIVE_STEPS && <li className="muted small">{t(`… 앞의 ${r.tools.length - LIVE_STEPS}단계`, `… ${r.tools.length - LIVE_STEPS} earlier steps`)}</li>}
                      {r.tools.slice(-LIVE_STEPS).map((label, k, shown) => (
                        <li key={r.tools.length - shown.length + k} className={k === shown.length - 1 ? 'now small' : 'muted small'}>
                          <span className="step-mark">{k === shown.length - 1 ? '›' : '✓'}</span>
                          {label}
                        </li>
                      ))}
                    </ol>
                  ) : (
                    <>
                      {message && <div className={`case-verdict small ${bad ? 'bad' : 'muted'}`}>{message}</div>}
                      {(r.netErrors.length > 0 || r.jsErrors.length > 0) && (
                        <div className="case-evidence mono" data-testid="auto-evidence">
                          {r.netErrors.length > 0 && (
                            <div>
                              {t('실패한 요청', 'Failed requests')}: {r.netErrors.slice(0, 3).join(' / ')}
                              {r.netErrors.length > 3 ? ` (+${r.netErrors.length - 3})` : ''}
                            </div>
                          )}
                          {r.jsErrors.length > 0 && (
                            <div>
                              {t('JavaScript 오류', 'JavaScript errors')}: {r.jsErrors.slice(0, 2).join(' / ')}
                              {r.jsErrors.length > 2 ? ` (+${r.jsErrors.length - 2})` : ''}
                            </div>
                          )}
                        </div>
                      )}
                      <div className="t-links small">
                        {r.screenshot && (
                          <button className="link" data-testid="auto-shot" title={t('케이스가 끝난 시점의 화면을 새 탭에서 엽니다', 'Opens the page as it was when the case ended in a new tab')} onClick={() => openImage(r.screenshot!)}>
                            {t('실패 시점 화면', 'Screen at failure')}
                          </button>
                        )}
                        {r.requestsId && (
                          <button className="link" data-testid="auto-requests" onClick={() => onViewRequests(r.requestsId!)} title={t('이 케이스가 보낸 요청과 콘솔 메시지를 개발자 도구에서 엽니다', 'Opens the requests and console messages of this case in Developer tools')}>
                            {t(`요청 ${r.requestCount ?? 0}건 보기`, `View ${r.requestCount ?? 0} request${r.requestCount === 1 ? '' : 's'}`)}
                          </button>
                        )}
                        <button className="link" data-testid="auto-detail-toggle" onClick={() => setOpen(isOpen ? null : r.id)}>
                          {isOpen ? t('접기', 'Hide') : r.tools.length ? t(`수행한 단계 ${r.tools.length}개 · 모델 답변`, `${r.tools.length} steps · model answer`) : t('케이스와 모델 답변', 'Case and model answer')}
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}
              {isOpen && (
                <div className="case-detail">
                  <pre>{shownText(r)}</pre>
                  {r.tools.length > 0 && (
                    <ol className="done-steps small muted">
                      {r.tools.map((label, k) => (
                        <li key={k}>{label}</li>
                      ))}
                    </ol>
                  )}
                  {r.toolErrors.length > 0 && (
                    <div className="small bad">
                      {t('동작 오류', 'Action errors')}: {r.toolErrors.join(' / ')}
                    </div>
                  )}
                  {r.answer && <pre className="answer">{r.answer}</pre>}
                  {r.screenshot && <img className="case-shot" src={r.screenshot} alt={t('마지막 화면', 'final screen')} onClick={() => openImage(r.screenshot!)} />}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </>
  );
}
