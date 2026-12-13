import { maskedUrl } from '../mask';
import { t } from '../i18n';
import { applyMask, maskReportUrls } from './steps';
import type { CaseResult, CaseStatus } from './batch';

/** The case text as reports and exports show it: secrets typed during the run masked. */
export function shownText(r: Pick<CaseResult, 'text' | 'textMask'>): string {
  return maskReportUrls(applyMask(r.text, r.textMask));
}

/** Mask after applying offsets to the original text. Keep rerun data untouched. */
function reportCase({ textMask, ...r }: CaseResult): CaseResult {
  return {
    ...r,
    title: maskReportUrls(r.title),
    verdict: maskReportUrls(r.verdict ?? ''),
    answer: maskReportUrls(r.answer ?? ''),
    error: r.error && maskReportUrls(r.error),
    warning: r.warning && maskReportUrls(r.warning),
    toolErrors: r.toolErrors.map(maskReportUrls),
    netErrors: r.netErrors.map(maskReportUrls),
    jsErrors: r.jsErrors.map(maskReportUrls),
    text: shownText({ text: r.text, textMask }),
    startUrl: r.startUrl && maskedUrl(r.startUrl),
    endUrl: r.endUrl && maskedUrl(r.endUrl),
  };
}

export function summarize(results: CaseResult[]) {
  const count = (s: CaseStatus) => results.filter((r) => r.status === s).length;
  // Cases still waiting their turn count as stopped only once the run is over (stop-on-fail skipped them).
  const live = results.some((r) => r.status === 'running');
  return { pass: count('pass'), fail: count('fail'), error: count('error') + count('unknown'), stopped: count('stopped') + (live ? 0 : count('pending')), skipped: count('skipped'), total: results.length };
}

export function statusLabel(s: CaseStatus) {
  const labels: Record<CaseStatus, string> = {
    pending: t('대기', 'pending'),
    running: t('진행 중', 'running'),
    pass: 'PASS',
    fail: 'FAIL',
    unknown: t('판정 없음', 'no verdict'),
    error: t('오류', 'error'),
    stopped: t('중단', 'stopped'),
    skipped: t('건너뜀', 'skipped'),
  };
  return labels[s];
}

export function toJSON(results: CaseResult[], meta?: { model: string; url?: string; startedAt: number }): string {
  return JSON.stringify(
    {
      meta: meta?.url ? { ...meta, url: maskedUrl(meta.url) } : meta,
      results: results.map(reportCase),
    },
    null,
    2,
  );
}

export function toMarkdown(results: CaseResult[], meta: { model: string; url?: string; startedAt: number }, opts: { images?: boolean } = {}): string {
  results = results.map(reportCase);
  const s = summarize(results);
  const lines = [
    t('# 자동 테스트 결과', '# Automated test results'),
    '',
    `- ${t('일시', 'Date')}: ${new Date(meta.startedAt).toLocaleString()}`,
    `- ${t('모델', 'Model')}: ${meta.model}`,
    ...(meta.url ? [`- ${t('시작 URL', 'Start URL')}: ${maskedUrl(meta.url)}`] : []),
    t(`- 결과: PASS ${s.pass} · FAIL ${s.fail} · 오류/판정없음 ${s.error} · 중단 ${s.stopped}${s.skipped ? ` · 건너뜀 ${s.skipped}` : ''} (총 ${s.total})`, `- Result: PASS ${s.pass} · FAIL ${s.fail} · error/no verdict ${s.error} · stopped ${s.stopped}${s.skipped ? ` · skipped ${s.skipped}` : ''} (${s.total} total)`),
    '',
    t('| # | 결과 | 테스트 | 단계 | 시간 | 판정 |', '| # | Result | Test | Steps | Time | Verdict |'),
    '|---|---|---|---|---|---|',
    ...results.map((r, i) => `| ${i + 1} | ${statusLabel(r.status)} | ${r.title.replace(/\|/g, '\\|')} | ${r.steps} | ${r.secs}s | ${(r.verdict || r.error || '').replace(/\|/g, '\\|')} |`),
    '',
  ];
  results.forEach((r, i) => {
    lines.push(`## ${i + 1}. ${r.title} — ${statusLabel(r.status)}`, '');
    lines.push('```', r.text, '```', '');
    if (r.startUrl) lines.push(`- URL: ${r.startUrl}${r.endUrl && r.endUrl !== r.startUrl ? ` → ${r.endUrl}` : ''}`);
    if (r.tools.length) lines.push(`- ${t('수행한 동작', 'Actions')} (${r.tools.length}): ${r.tools.join(' → ')}`);
    if (r.toolErrors.length) lines.push(`- ${t('동작 오류', 'Action errors')}: ${r.toolErrors.join(' / ')}`);
    if (r.netErrors.length) lines.push(`- ${t('실패한 요청', 'Failed requests')}: ${r.netErrors.join(' / ')}`);
    if (r.jsErrors.length) lines.push(`- ${t('페이지 JavaScript 오류', 'Page JavaScript errors')}: ${r.jsErrors.join(' / ')}`);
    if (r.warning) lines.push(`- ${t('경고', 'Warning')}: ${r.warning}`);
    if (r.error) lines.push(`- ${t('실행 오류', 'Run error')}: ${r.error}`);
    if (r.answer) lines.push('', t('**모델의 답변**', "**Model's answer**"), '', r.answer.trim());
    if (opts.images && r.screenshot) lines.push('', `![${t('마지막 화면', 'final screen')}](${r.screenshot})`);
    lines.push('');
  });
  return lines.join('\n');
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** A self-contained HTML report (inline styles and screenshots) that opens anywhere and can be sent to a teammate. */
export function toHTML(results: CaseResult[], meta: { model: string; url?: string; startedAt: number }): string {
  results = results.map(reportCase);
  const s = summarize(results);
  const title = t('자동 테스트 결과', 'Automated test results');
  const row = (r: CaseResult, i: number) =>
    `<tr class="${r.status}"><td>${i + 1}</td><td><b>${escapeHtml(statusLabel(r.status))}</b></td><td><a href="#case-${i + 1}">${escapeHtml(r.title)}</a></td><td>${r.steps}</td><td>${r.secs}s</td><td>${escapeHtml(r.verdict || r.error || '')}</td></tr>`;
  const list = (label: string, items: string[]) => (items.length ? `<p><b>${escapeHtml(label)}:</b> ${items.map(escapeHtml).join(' / ')}</p>` : '');
  const section = (r: CaseResult, i: number) =>
    [
      `<section id="case-${i + 1}" class="${r.status}"><h2>${i + 1}. ${escapeHtml(r.title)} — ${escapeHtml(statusLabel(r.status))}</h2>`,
      `<pre>${escapeHtml(r.text)}</pre>`,
      r.startUrl ? `<p>URL: ${escapeHtml(r.startUrl)}${r.endUrl && r.endUrl !== r.startUrl ? ` → ${escapeHtml(r.endUrl)}` : ''}</p>` : '',
      list(`${t('수행한 동작', 'Actions')} (${r.tools.length})`, r.tools),
      list(t('동작 오류', 'Action errors'), r.toolErrors),
      list(t('실패한 요청', 'Failed requests'), r.netErrors),
      list(t('페이지 JavaScript 오류', 'Page JavaScript errors'), r.jsErrors),
      r.warning ? `<p><b>${escapeHtml(t('경고', 'Warning'))}:</b> ${escapeHtml(r.warning)}</p>` : '',
      r.error ? `<p><b>${escapeHtml(t('실행 오류', 'Run error'))}:</b> ${escapeHtml(r.error)}</p>` : '',
      r.answer ? `<details open><summary>${escapeHtml(t('모델의 답변', "Model's answer"))}</summary><pre class="answer">${escapeHtml(r.answer.trim())}</pre></details>` : '',
      r.screenshot ? `<img src="${r.screenshot}" alt="${escapeHtml(t('마지막 화면', 'final screen'))}">` : '',
      '</section>',
    ].join('\n');
  return `<!doctype html>
<html lang="${t('ko', 'en')}"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>
body{font:14px/1.5 -apple-system,system-ui,sans-serif;max-width:900px;margin:24px auto;padding:0 16px;color:#222}
table{border-collapse:collapse;width:100%}td,th{border:1px solid #ddd;padding:4px 8px;text-align:left;vertical-align:top}
tr.pass td:nth-child(2){color:#1a7f37}tr.fail td:nth-child(2),tr.error td:nth-child(2){color:#c62828}
section{border-left:4px solid #bbb;padding-left:12px;margin:24px 0}section.pass{border-color:#1a7f37}section.fail,section.error{border-color:#c62828}
pre{white-space:pre-wrap;background:#f6f6f6;padding:8px;border-radius:4px}img{max-width:100%;border:1px solid #ddd;border-radius:4px}
</style></head><body>
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(t('일시', 'Date'))}: ${escapeHtml(new Date(meta.startedAt).toLocaleString())} · ${escapeHtml(t('모델', 'Model'))}: ${escapeHtml(meta.model)}${meta.url ? ` · ${escapeHtml(t('시작 URL', 'Start URL'))}: ${escapeHtml(maskedUrl(meta.url))}` : ''}</p>
<p><b>PASS ${s.pass} · FAIL ${s.fail} · ${escapeHtml(t('오류/판정없음', 'error/no verdict'))} ${s.error} · ${escapeHtml(t('중단', 'stopped'))} ${s.stopped}${s.skipped ? ` · ${escapeHtml(t('건너뜀', 'skipped'))} ${s.skipped}` : ''} / ${escapeHtml(t('총', 'total'))} ${s.total}</b></p>
<table><thead><tr><th>#</th><th>${escapeHtml(t('결과', 'Result'))}</th><th>${escapeHtml(t('테스트', 'Test'))}</th><th>${escapeHtml(t('단계', 'Steps'))}</th><th>${escapeHtml(t('시간', 'Time'))}</th><th>${escapeHtml(t('판정', 'Verdict'))}</th></tr></thead>
<tbody>${results.map(row).join('')}</tbody></table>
${results.map(section).join('\n')}
<p><small>Palinurus</small></p>
</body></html>`;
}
