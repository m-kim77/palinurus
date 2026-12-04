/**
 * Automation: a list of test cases run one after another on the target tab,
 * each in a fresh conversation, with a PASS/FAIL verdict parsed from the
 * model's answer and the page's own evidence (failed requests, JavaScript
 * errors) collected alongside, so a bug the model missed still shows up.
 */
import { BrowserController } from '../browser/actions';
import { consoleLog } from '../browser/console';
import { debuggerManager } from '../browser/debugger';
import type { SnapshotMemo } from '../browser/delta';
import { dialogs } from '../browser/dialogs';
import { isNoiseRequest, networkLog, redactUrl, shortUrl } from '../browser/network';
import { newTabs } from '../browser/newtabs';
import type { FolderSource } from '../files/store';
import { createClient, type ChatMessage, type ProviderConfig } from '../providers';
import { buildSystemPrompt, runAgent } from './agent';
import { applyMask, maskSecrets, secretRanges, type Step } from './steps';
import { pruneHistory } from './history';
import { t } from '../i18n';
import { hasKorean, buildUserTurn } from './prompt';
import { describeCall } from './tools';
import { siteRefusal, type SitePolicy } from './sites';
import { readCaseDirectives } from './case-checks';

export interface BatchCase {
  id: string;
  title: string;
  text: string;
}

export type CaseStatus = 'pending' | 'running' | 'pass' | 'fail' | 'unknown' | 'error' | 'stopped';

export interface CaseResult {
  id: string;
  title: string;
  text: string;
  status: CaseStatus;
  /** The model's own last line, e.g. "결과: FAIL - 합계가 다름". */
  verdict: string;
  answer: string;
  steps: number;
  secs: number;
  tools: string[];
  /** Tool calls that returned an error. */
  toolErrors: string[];
  /** Requests that failed or got a 4xx/5xx during the case. */
  netErrors: string[];
  /** Uncaught exceptions / console.error during the case. */
  jsErrors: string[];
  error?: string;
  startUrl?: string;
  endUrl?: string;
  /** JPEG data URL of the page when the case ended; kept for cases that did not pass. */
  screenshot?: string;
  /** The browser actions that succeeded, for the Playwright export. */
  script?: Step[];
  /** Where values typed into password-like fields occur in `text`; reports and exports show them masked. */
  textMask?: [number, number][];
}

/** The case text as reports and exports show it: secrets typed during the run masked. */
export function shownText(r: Pick<CaseResult, 'text' | 'textMask'>): string {
  return applyMask(r.text, r.textMask);
}

const VAR_LINE = /^\s*@([\w.-]+)\s*=\s*(.*)$/;

/**
 * Cases are separated by blank lines. "# …" lines are comments. A leading
 * "1." / "TC3:" / "- " marker is stripped from the title (the first line).
 * "@name = value" lines define variables used as {{name}} in any case
 * (credentials, URLs, test data), so a suite can be shared without editing every case.
 */
export function parseCases(text: string): BatchCase[] {
  const vars = new Map<string, string>();
  for (const line of text.split(/\r\n?|\n/)) {
    const m = VAR_LINE.exec(line);
    if (m) vars.set(m[1], m[2].trim());
  }
  const substitute = (s: string) => s.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (all, name: string) => vars.get(name) ?? all);
  const blocks = text
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)
    .map((b) =>
      b
        .split('\n')
        .filter((l) => !/^\s*(#|\/\/)/.test(l) && !VAR_LINE.test(l))
        .join('\n')
        .trim(),
    )
    .filter(Boolean);
  return blocks.map((body, i) => {
    const text = substitute(body);
    const first = text.split('\n')[0].replace(/^\s*(?:[-*]|\d+[.)]|TC\s*\d+\s*[:.]|\[[^\]]*\])\s*/i, '').trim();
    return { id: `case-${i + 1}`, title: first.length > 80 ? first.slice(0, 79) + '…' : first, text };
  });
}

const VERDICT = /(?:결과|result|verdict)\s*[:：]?\s*[*`_]*\s*(PASS|FAIL)\b[*`_]*\s*(?:[-–—:]\s*(.*))?/gi;
/** A line that is a verdict, not a sentence quoting one: it starts with the label (after Markdown marks). */
const VERDICT_LINE = /^[\s>*_#`-]*(?:결과|result|verdict)\s*[:：]?\s*[*`_]*\s*(?:PASS|FAIL)\b/i;

/**
 * The verdict the prompt asks for: the last line that starts with "결과: PASS|FAIL" /
 * "Result: PASS|FAIL" (after Markdown marks), else a last line that ends with one ("… 결과: PASS").
 * A PASS/FAIL quoted inside a sentence does not count.
 */
export function parseVerdict(answer: string): { status: 'pass' | 'fail' | 'unknown'; line: string } {
  const lines = answer.split(/\r?\n/).filter((l) => l.replace(/[\s*_`]/g, ''));
  const lastMatch = (line: string) => {
    let m: RegExpExecArray | null = null;
    VERDICT.lastIndex = 0;
    for (let x = VERDICT.exec(line); x; x = VERDICT.exec(line)) m = x;
    return m;
  };
  const head = lines.findLast((l) => VERDICT_LINE.test(l));
  let m = head ? lastMatch(head) : null;
  if (!m) {
    const tail = lines.at(-1) ?? '';
    const x = lastMatch(tail);
    if (x && !tail.slice(x.index + x[0].length).replace(/[\s*_`.!。]/g, '')) m = x;
  }
  if (!m) return { status: 'unknown', line: '' };
  const status = m[1].toUpperCase() === 'PASS' ? 'pass' : 'fail';
  const reason = (m[2] ?? '').trim();
  return { status, line: `${status.toUpperCase()}${reason ? ` - ${reason}` : ''}` };
}

/**
 * The page's own evidence weighed against the model's verdict. Uncaught exceptions, 5xx responses
 * and requests that failed outright turn a PASS into a FAIL; 4xx responses and console.error output
 * may be what the case expects (a rejected login), so they only flag the PASS for a look.
 */
export function applyEvidence(
  v: { status: 'pass' | 'fail' | 'unknown'; line: string },
  ev: { serious: string[]; minor: string[] },
): { status: 'pass' | 'fail' | 'unknown'; line: string } {
  if (v.status !== 'pass') return v;
  if (ev.serious.length) {
    const first = ev.serious[0] + (ev.serious.length > 1 ? ` (+${ev.serious.length - 1})` : '');
    return { status: 'fail', line: t(`FAIL - 모델은 PASS로 판정했지만 실행 중 오류가 수집됐습니다: ${first}`, `FAIL - The model judged PASS, but errors were collected during the case: ${first}`) };
  }
  if (ev.minor.length) return { status: 'pass', line: `${v.line} ${t(`(수집된 오류 ${ev.minor.length}건 — 의도된 것인지 확인하세요)`, `(${ev.minor.length} error${ev.minor.length === 1 ? '' : 's'} collected — check they were expected)`)}` };
  return v;
}

export function casePrompt(c: BatchCase, directives = readCaseDirectives(c.text)): string {
  const { setup, steps } = directives;
  const lines = (setupLabel: string, testLabel: string) => setup.length ? [setupLabel, ...setup.map((s) => `- ${s}`), '', testLabel, ...steps] : steps;
  if (hasKorean(c.text)) {
    return [
      '다음 테스트 케이스를 이 페이지에서 직접 수행하고 결과를 판정해줘.',
      '',
      ...lines('먼저 수행할 준비 단계', '준비가 끝나면 수행할 테스트'),
      '',
      '실제 화면에서 확인한 내용, 네트워크 응답 상태(4xx/5xx), 페이지의 JavaScript 오류를 근거로 판정해. 기대 결과가 적혀 있지 않으면 "오류 없이 정상 동작하는가"를 기준으로 판정해. 눌러도 아무 반응이 없거나 오류 응답이 있으면 FAIL이야.',
      '마지막 줄에 "결과: PASS" 또는 "결과: FAIL - 이유" 형식으로 적어줘.',
    ].join('\n');
  }
  return [
    'Carry out the following test case on this page yourself and judge the outcome.',
    '',
    ...lines('Complete these setup steps first', 'Then run this test'),
    '',
    'Judge from what you actually see on the page, the network response statuses (4xx/5xx) and JavaScript errors reported after your actions. If no expected result is given, judge whether the feature works without errors. No reaction to a click, or an error response, means FAIL.',
    'End with a last line in the form "Result: PASS" or "Result: FAIL - reason".',
  ].join('\n');
}

export interface BatchOptions {
  cases: BatchCase[];
  provider: ProviderConfig;
  tabId: number;
  folders: FolderSource[];
  maxSteps: number;
  attachPage: boolean;
  /** Navigate here before every case (empty: start each case where the previous one ended). */
  startUrl?: string;
  /** Leave the remaining cases unrun after the first one that does not pass. */
  stopOnFail?: boolean;
  /** Site limit for every case (also checked for startUrl). */
  sites?: SitePolicy;
  /** false: no check_links tool. */
  linkCheck?: boolean;
  signal: AbortSignal;
  onUpdate: (results: CaseResult[]) => void;
}

/** Chrome can observe the document response even when the previous tab could not be debugged. */
async function loadStartPage(browser: BrowserController, url: string) {
  const event = chrome.webRequest.onResponseStarted;
  let response: { url: string; status: number } | undefined;
  const record = (details: chrome.webRequest.OnResponseStartedDetails) => {
    response = { url: details.url, status: details.statusCode };
  };
  event.addListener(record, { tabId: browser.tabId, urls: ['<all_urls>'], types: ['main_frame'] });
  try {
    await browser.navigate(url);
    await browser.settle();
    return response;
  } finally {
    event.removeListener(record);
  }
}

export async function runBatch(opts: BatchOptions): Promise<CaseResult[]> {
  const results: CaseResult[] = opts.cases.map((c) => ({
    id: c.id,
    title: c.title,
    text: c.text,
    status: 'pending',
    verdict: '',
    answer: '',
    steps: 0,
    secs: 0,
    tools: [],
    toolErrors: [],
    netErrors: [],
    jsErrors: [],
  }));
  const emit = () => opts.onUpdate(results.map((r) => ({ ...r })));
  emit();
  const client = createClient(opts.provider);
  const vision = !!opts.provider.vision;
  const browser = new BrowserController(opts.tabId, opts.signal);
  dialogs.begin(opts.tabId);
  newTabs.begin(opts.tabId);
  try {
    for (let i = 0; i < opts.cases.length; i++) {
      const c = opts.cases[i];
      const r = results[i];
      if (opts.signal.aborted) {
        r.status = 'stopped';
        continue;
      }
      r.status = 'running';
      emit();
      const t0 = Date.now();
      const secrets = new Set<string>();
      try {
        const directives = readCaseDirectives(c.text);
        if (directives.error) throw new Error(directives.error);
        const startUrl = directives.startUrl ?? opts.startUrl;
        // Before the start page loads, so its own response (a 503, say) is recorded too.
        await debuggerManager.attach(opts.tabId).catch(() => {});
        if (startUrl) {
          const why = opts.sites && siteRefusal(startUrl, opts.sites);
          if (why) throw new Error(`${t('시작 주소가 사이트 제한 밖입니다', 'The start URL is outside the site limit')}: ${why}`);
        }
        const startResponse = startUrl ? await loadStartPage(browser, startUrl) : undefined;
        r.startUrl = (await browser.tab()).url;
        const landedWhy = startUrl && opts.sites && r.startUrl ? siteRefusal(r.startUrl, opts.sites) : undefined;
        if (landedWhy) throw new Error(`${t('시작 주소가 사이트 제한 밖으로 이동했습니다', 'The start URL went outside the site limit')}: ${landedWhy}`);
        // A page that could not be attached to before (new tab page) can be now.
        await debuggerManager.attach(opts.tabId).catch(() => {});
        await debuggerManager.setFocusEmulation(opts.tabId, true);
        const memo: SnapshotMemo = {}; // each case is a fresh conversation
        const turn = await buildUserTurn({ browser, tabUrl: r.startUrl, attachPage: opts.attachPage, vision, attachments: [], text: casePrompt(c, directives), memo });
        const history: ChatMessage[] = [{ role: 'user', content: turn.content, images: turn.images.length ? turn.images : undefined }];
        let finalText = '';
        const toolIndex = new Map<string, number>();
        let runError: string | undefined;
        let reason = '';
        await runAgent({
          client,
          contextLimit: opts.provider.numCtx || (opts.provider.kind === 'ollama' ? 16384 : undefined),
          ctx: { browser, folders: opts.folders, vision, signal: opts.signal, memo, sites: opts.sites, linkCheck: opts.linkCheck },
          history,
          maxSteps: opts.maxSteps,
          signal: opts.signal,
          onEvent: (e) => {
            if (e.type === 'assistant' && e.content) finalText = e.content;
            if (e.type === 'tool-start') {
              toolIndex.set(e.call.id, r.tools.length);
              r.tools.push(describeCall(e.call.name, e.call.arguments));
              r.steps = r.tools.length;
              emit();
            }
            // A typed secret is masked in the label once the action knows its field.
            if (e.type === 'tool-end' && e.output.label && toolIndex.has(e.call.id)) r.tools[toolIndex.get(e.call.id)!] = e.output.label;
            if (e.type === 'tool-end' && e.output.secretValue) secrets.add(e.output.secretValue);
            if (e.type === 'tool-end' && e.output.error) r.toolErrors.push(`${e.output.label ?? describeCall(e.call.name, e.call.arguments)}: ${e.output.text.split('\n')[0].slice(0, 160)}`);
            if (e.type === 'tool-end' && !e.output.error && e.output.step) (r.script ??= []).push(e.output.step);
            if (e.type === 'done') {
              reason = e.reason;
              if (e.reason === 'error') runError = e.error;
            }
          },
        });
        r.answer = finalText;
        let v = parseVerdict(finalText);
        if (v.status === 'unknown' && reason === 'answer' && !opts.signal.aborted) {
          // Some models forget the verdict line; one short follow-up (no tools) beats losing the case.
          const ask = t('위 테스트의 판정을 "결과: PASS" 또는 "결과: FAIL - 이유" 한 줄로만 적어줘.', 'Give the verdict for the test above as a single line: "Result: PASS" or "Result: FAIL - reason".');
          const res = await client
            .chat([{ role: 'system', content: buildSystemPrompt({ folders: opts.folders, vision }) }, ...pruneHistory(history), { role: 'user', content: ask }], [], opts.signal)
            .catch(() => null);
          if (res?.content) {
            const again = parseVerdict(res.content);
            if (again.status !== 'unknown') {
              v = again;
              r.answer = `${finalText}\n\n${res.content.trim()}`;
            }
          }
        }
        if (directives.checks.length && !runError && (reason === 'answer' || reason === 'max-steps')) {
          const failed: number[] = [];
          for (const [index, check] of directives.checks.entries()) {
            if (await browser.checkCase(check) === false) failed.push(index + 1);
          }
          if (failed.length) {
            const summary = t(`검증 실패 (${failed.join(', ')}번)`, `Checks failed (${failed.join(', ')})`);
            v = { status: 'fail', line: v.status === 'fail' ? `${v.line} · ${summary}` : `FAIL - ${summary}` };
          } else if (v.line && !opts.signal.aborted) {
            v.line += ` · ${t(`검증 ${directives.checks.length}개 통과`, `${directives.checks.length} checks passed`)}`;
          }
        }
        r.endUrl = (await browser.tab().catch(() => ({ url: '' }))).url;
        // By time, not by position: the log drops its oldest entries when full and can be cleared mid-run.
        const bad = networkLog.entries.filter(
          (e) =>
            e.tabId === opts.tabId &&
            e.startedAt >= t0 &&
            !['Image', 'Font', 'Stylesheet', 'Media', 'Script'].includes(e.resourceType) &&
            !isNoiseRequest(e.url, { errorText: e.errorText, pageUrl: r.startUrl }) &&
            (e.failed || (e.status ?? 0) >= 400),
        );
        const describeNet = (e: (typeof bad)[number]) => `${e.method} ${shortUrl(redactUrl(e.url), 80)} → ${e.failed ? `FAILED ${e.errorText ?? ''}` : e.status}`;
        r.netErrors = bad.map(describeNet);
        const errors = consoleLog.since(opts.tabId, t0).filter((e) => e.level === 'error');
        r.jsErrors = [...new Set(errors.map((e) => e.text))];
        const aborted = (e: (typeof bad)[number]) => !!e.failed && /^(net::ERR_ABORTED|canceled)$/i.test((e.errorText ?? '').trim());
        const seriousNet = bad.filter((e) => (e.failed && !aborted(e)) || (e.status ?? 0) >= 500).map(describeNet);
        if (startResponse && startResponse.status >= 400 && !bad.some((e) => e.resourceType === 'Document' && e.url === startResponse.url && e.status === startResponse.status)) {
          const evidence = `GET ${shortUrl(redactUrl(startResponse.url), 80)} → ${startResponse.status}`;
          r.netErrors.unshift(evidence);
          if (startResponse.status >= 500) seriousNet.unshift(evidence);
        }
        const exceptions = [...new Set(errors.filter((e) => e.source === 'exception').map((e) => e.text))];
        v = applyEvidence(v, {
          serious: [...exceptions, ...seriousNet],
          minor: [...r.netErrors.filter((x) => !seriousNet.includes(x)), ...r.jsErrors.filter((x) => !exceptions.includes(x))],
        });
        r.verdict = v.line;
        if (opts.signal.aborted || reason === 'aborted' || reason === 'declined') r.status = 'stopped';
        else if (runError) {
          r.status = 'error';
          r.error = runError;
        } else if (reason === 'max-steps' && v.status === 'unknown') {
          r.status = 'error';
          r.error = t(`최대 단계(${opts.maxSteps})에 도달해 판정하지 못했습니다.`, `Reached the maximum of ${opts.maxSteps} steps without a verdict.`);
        } else r.status = v.status;
      } catch (e) {
        r.status = opts.signal.aborted ? 'stopped' : 'error';
        r.error = (e as Error).message;
      }
      // Keep the original case for reruns and mask the report even when the run ends with an error.
      if (secrets.size) {
        const mask = (s: string) => maskSecrets(s, secrets);
        r.textMask = secretRanges(r.text, secrets);
        r.title = mask(r.title);
        r.answer = mask(r.answer);
        r.verdict = mask(r.verdict);
        r.tools = r.tools.map(mask);
        r.toolErrors = r.toolErrors.map(mask);
        r.netErrors = r.netErrors.map(mask);
        r.jsErrors = r.jsErrors.map(mask);
        if (r.error) r.error = mask(r.error);
      }
      r.startUrl = r.startUrl && redactUrl(r.startUrl);
      r.endUrl = r.endUrl && redactUrl(r.endUrl);
      r.secs = Math.round((Date.now() - t0) / 100) / 10;
      emit();
      if (!opts.signal.aborted && ['fail', 'error', 'unknown'].includes(r.status)) {
        // What the page looked like when the case ended: evidence for the report.
        r.screenshot = await browser.screenshot().catch(() => undefined);
        emit();
        if (opts.stopOnFail) break;
      }
    }
  } finally {
    dialogs.end(opts.tabId);
    newTabs.end(opts.tabId);
    debuggerManager.setFocusEmulation(opts.tabId, false);
  }
  return results;
}

export function summarize(results: CaseResult[]) {
  const count = (s: CaseStatus) => results.filter((r) => r.status === s).length;
  // Cases still waiting their turn count as stopped only once the run is over (stop-on-fail skipped them).
  const live = results.some((r) => r.status === 'running');
  return { pass: count('pass'), fail: count('fail'), error: count('error') + count('unknown'), stopped: count('stopped') + (live ? 0 : count('pending')), total: results.length };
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
  };
  return labels[s];
}

export function toJSON(results: CaseResult[], meta?: { model: string; url?: string; startedAt: number }): string {
  return JSON.stringify(
    {
      meta: meta?.url ? { ...meta, url: redactUrl(meta.url) } : meta,
      results: results.map(({ textMask, text, startUrl, endUrl, ...rest }) => ({
        ...rest,
        text: applyMask(text, textMask),
        startUrl: startUrl && redactUrl(startUrl),
        endUrl: endUrl && redactUrl(endUrl),
      })),
    },
    null,
    2,
  );
}

export function toMarkdown(results: CaseResult[], meta: { model: string; url?: string; startedAt: number }, opts: { images?: boolean } = {}): string {
  const s = summarize(results);
  const lines = [
    t('# 자동 테스트 결과', '# Automated test results'),
    '',
    `- ${t('일시', 'Date')}: ${new Date(meta.startedAt).toLocaleString()}`,
    `- ${t('모델', 'Model')}: ${meta.model}`,
    ...(meta.url ? [`- ${t('시작 URL', 'Start URL')}: ${meta.url}`] : []),
    t(`- 결과: PASS ${s.pass} · FAIL ${s.fail} · 오류/판정없음 ${s.error} · 중단 ${s.stopped} (총 ${s.total})`, `- Result: PASS ${s.pass} · FAIL ${s.fail} · error/no verdict ${s.error} · stopped ${s.stopped} (${s.total} total)`),
    '',
    t('| # | 결과 | 테스트 | 단계 | 시간 | 판정 |', '| # | Result | Test | Steps | Time | Verdict |'),
    '|---|---|---|---|---|---|',
    ...results.map((r, i) => `| ${i + 1} | ${statusLabel(r.status)} | ${r.title.replace(/\|/g, '\\|')} | ${r.steps} | ${r.secs}s | ${(r.verdict || r.error || '').replace(/\|/g, '\\|')} |`),
    '',
  ];
  results.forEach((r, i) => {
    lines.push(`## ${i + 1}. ${r.title} — ${statusLabel(r.status)}`, '');
    lines.push('```', shownText(r), '```', '');
    if (r.startUrl) lines.push(`- URL: ${r.startUrl}${r.endUrl && r.endUrl !== r.startUrl ? ` → ${r.endUrl}` : ''}`);
    if (r.tools.length) lines.push(`- ${t('수행한 동작', 'Actions')} (${r.tools.length}): ${r.tools.join(' → ')}`);
    if (r.toolErrors.length) lines.push(`- ${t('동작 오류', 'Action errors')}: ${r.toolErrors.join(' / ')}`);
    if (r.netErrors.length) lines.push(`- ${t('실패한 요청', 'Failed requests')}: ${r.netErrors.join(' / ')}`);
    if (r.jsErrors.length) lines.push(`- ${t('페이지 JavaScript 오류', 'Page JavaScript errors')}: ${r.jsErrors.join(' / ')}`);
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
  const s = summarize(results);
  const title = t('자동 테스트 결과', 'Automated test results');
  const row = (r: CaseResult, i: number) =>
    `<tr class="${r.status}"><td>${i + 1}</td><td><b>${escapeHtml(statusLabel(r.status))}</b></td><td><a href="#case-${i + 1}">${escapeHtml(r.title)}</a></td><td>${r.steps}</td><td>${r.secs}s</td><td>${escapeHtml(r.verdict || r.error || '')}</td></tr>`;
  const list = (label: string, items: string[]) => (items.length ? `<p><b>${escapeHtml(label)}:</b> ${items.map(escapeHtml).join(' / ')}</p>` : '');
  const section = (r: CaseResult, i: number) =>
    [
      `<section id="case-${i + 1}" class="${r.status}"><h2>${i + 1}. ${escapeHtml(r.title)} — ${escapeHtml(statusLabel(r.status))}</h2>`,
      `<pre>${escapeHtml(shownText(r))}</pre>`,
      r.startUrl ? `<p>URL: ${escapeHtml(r.startUrl)}${r.endUrl && r.endUrl !== r.startUrl ? ` → ${escapeHtml(r.endUrl)}` : ''}</p>` : '',
      list(`${t('수행한 동작', 'Actions')} (${r.tools.length})`, r.tools),
      list(t('동작 오류', 'Action errors'), r.toolErrors),
      list(t('실패한 요청', 'Failed requests'), r.netErrors),
      list(t('페이지 JavaScript 오류', 'Page JavaScript errors'), r.jsErrors),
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
<p>${escapeHtml(t('일시', 'Date'))}: ${escapeHtml(new Date(meta.startedAt).toLocaleString())} · ${escapeHtml(t('모델', 'Model'))}: ${escapeHtml(meta.model)}${meta.url ? ` · ${escapeHtml(t('시작 URL', 'Start URL'))}: ${escapeHtml(meta.url)}` : ''}</p>
<p><b>PASS ${s.pass} · FAIL ${s.fail} · ${escapeHtml(t('오류/판정없음', 'error/no verdict'))} ${s.error} · ${escapeHtml(t('중단', 'stopped'))} ${s.stopped} / ${escapeHtml(t('총', 'total'))} ${s.total}</b></p>
<table><thead><tr><th>#</th><th>${escapeHtml(t('결과', 'Result'))}</th><th>${escapeHtml(t('테스트', 'Test'))}</th><th>${escapeHtml(t('단계', 'Steps'))}</th><th>${escapeHtml(t('시간', 'Time'))}</th><th>${escapeHtml(t('판정', 'Verdict'))}</th></tr></thead>
<tbody>${results.map(row).join('')}</tbody></table>
${results.map(section).join('\n')}
<p><small>Palinurus</small></p>
</body></html>`;
}
