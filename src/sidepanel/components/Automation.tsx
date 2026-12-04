import { useEffect, useRef, useState } from 'react';
import { runAgent } from '../../lib/agent/agent';
import { parseCases, runBatch, shownText, statusLabel, summarize, toHTML, toJSON, toMarkdown, type CaseResult } from '../../lib/agent/batch';
import { toPlaywright } from '../../lib/agent/steps';
import { readCaseDirectives } from '../../lib/agent/case-checks';
import { buildUserTurn } from '../../lib/agent/prompt';
import { runLock } from '../../lib/agent/runlock';
import { BrowserController, isControllableUrl } from '../../lib/browser/actions';
import { redactUrl } from '../../lib/browser/network';
import { createClient, type ChatMessage } from '../../lib/providers';
import type { FolderSource } from '../../lib/files/store';
import { t } from '../../lib/i18n';
import { activeProvider, sitePolicy, type Settings } from '../../lib/settings';
import { syncServedModel } from '../../lib/providers/served';
import type { TargetTab } from '../hooks';

const STORE_KEY = 'automation';

interface Meta {
  model: string;
  url?: string;
  startedAt: number;
}

interface Run {
  meta: Meta;
  results: CaseResult[];
}

interface Stored {
  text: string;
  startUrl: string;
  useStartUrl: boolean;
  stopOnFail?: boolean;
  results?: CaseResult[];
  meta?: Meta;
  /** Finished runs, newest first (for regression checks and looking back). */
  history?: Run[];
}

const MAX_HISTORY = 20;
/** Runs that keep their failure screenshots (older ones keep only text). */
const KEEP_SHOTS = 3;

/** Shows a data-URL image in a tab (top-level data: URLs are blocked, blob: URLs are not). */
function openImage(dataUrl: string) {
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
function previousStatus(r: CaseResult, prev?: Run): CaseResult['status'] | undefined {
  const p = prev?.results.find((x) => x.text === r.text);
  if (!p || p.status === r.status || !['pass', 'fail'].includes(p.status) || !['pass', 'fail'].includes(r.status)) return undefined;
  return p.status;
}

const templates = (): { label: string; text: string }[] => [
  {
    label: t('스모크 테스트', 'Smoke test'),
    text: t(
      [
        '# 빈 줄로 테스트 케이스를 구분합니다. #으로 시작하는 줄은 무시됩니다.',
        '페이지의 모든 메뉴/링크를 하나씩 눌러서 각 페이지가 정상적으로 열리는지(404, 오류 메시지, 빈 화면이 없는지) 확인해줘. 외부 사이트로 나가는 링크는 제외하고, 하나를 확인하면 원래 페이지로 돌아와서 다음 링크를 확인해.',
        '',
        '페이지에 있는 버튼들을 하나씩 눌러보고, 눌렀을 때 아무 반응이 없거나 오류가 나는 버튼이 있는지 확인해줘. 결제/삭제/전송처럼 되돌릴 수 없는 버튼은 누르지 마.',
      ].join('\n'),
      [
        '# Separate test cases with a blank line. Lines starting with # are ignored.',
        'Click every menu item/link on the page one by one and check that each page opens correctly (no 404, error message or blank screen). Skip links to external sites; after checking one, go back to the original page and check the next.',
        '',
        'Click each button on the page one by one and report any button that does nothing or raises an error. Do not press buttons that cannot be undone (payment, delete, send).',
      ].join('\n'),
    ),
  },
  {
    label: t('폼 검증', 'Form validation'),
    text: t(
      [
        '페이지의 입력 폼에 모든 칸을 비운 채 제출해서, 필수 항목에 대한 안내 메시지가 나오는지 확인해줘. 기대 결과: 제출되지 않고 어떤 칸이 필요한지 알려준다.',
        '',
        '이메일 칸에 "abc"처럼 잘못된 형식을 넣고 제출해서 형식 오류 메시지가 나오는지 확인해줘. 기대 결과: 잘못된 이메일이라는 안내가 나오고 제출되지 않는다.',
        '',
        '모든 칸에 올바른 값을 넣고 제출해서 정상 처리되는지 확인해줘. 기대 결과: 완료 메시지가 보이고 오류 응답(4xx/5xx)이 없다.',
      ].join('\n'),
      [
        'Submit the form on the page with every field empty and check that it says which fields are required. Expected: nothing is submitted and the required fields are pointed out.',
        '',
        'Enter an invalid value such as "abc" in the email field and submit. Expected: an invalid-email message appears and nothing is submitted.',
        '',
        'Fill every field with valid values and submit. Expected: a success message appears and there are no error responses (4xx/5xx).',
      ].join('\n'),
    ),
  },
  {
    label: t('검증 예시', 'Explicit checks'),
    text: t(
      '# 준비 URL은 테스트 환경 주소로 바꾸세요.\n프로필 저장 테스트\n준비 URL: http://localhost:3000/profile\n준비: 이름 입력칸을 비워줘.\n이름에 Pilot을 입력하고 저장 버튼을 눌러줘.\n검증 문구: 저장 완료\n검증 URL: /profile\n검증 값: ["#display-name", "Pilot"]',
      '# Change the setup URL to your test environment.\nSave a profile\nSetup URL: http://localhost:3000/profile\nSetup: Clear the name field.\nEnter Pilot as the name and click Save.\nCheck text: Saved\nCheck URL: /profile\nCheck value: ["#display-name", "Pilot"]',
    ),
  },
  {
    label: t('쇼핑몰 예시', 'Shop example'),
    text: t(
      [
        '상품 목록에서 상품 2개를 장바구니에 담아줘. 기대 결과: 장바구니 합계가 두 상품 가격의 합과 같다.',
        '',
        '쿠폰 코드에 WELCOME10을 입력하고 적용을 눌러줘. 기대 결과: 적용되었다는 메시지가 보이고 합계가 10% 할인된다.',
        '',
        '장바구니에 상품을 담고 주문하기를 눌러줘. 기대 결과: 주문 완료 메시지와 주문번호가 보인다.',
      ].join('\n'),
      [
        'Add two products from the product list to the cart. Expected: the cart total equals the sum of the two prices.',
        '',
        'Enter the coupon code WELCOME10 and apply it. Expected: a confirmation message appears and the total is 10% lower.',
        '',
        'Add a product to the cart and place the order. Expected: an order-complete message with an order number appears.',
      ].join('\n'),
    ),
  },
];

const suggestPrompt = () =>
  t(
    [
      '이 페이지를 살펴보고(필요하면 같은 사이트의 링크 주소 2~3개까지만 navigate로 열어 본 뒤 돌아와서), 이 사이트에서 검증할 만한 테스트 케이스를 5~8개 제안해줘. 페이지를 클릭하거나 입력하지는 마.',
      '형식: 각 케이스는 "수행 절차 한두 문장" 다음 줄에 "기대 결과: …"를 쓰고, 케이스 사이는 빈 줄 하나로 구분해.',
      '제목, 번호, 머리말, 설명 없이 케이스만 출력해. 결제·삭제·전송처럼 되돌릴 수 없는 동작은 케이스에 넣지 마.',
    ].join('\n'),
    [
      'Look around this page (if needed, open at most 2-3 same-site link URLs with navigate and come back) and suggest 5-8 test cases worth verifying on this site. Do not click or type on the page.',
      'Format: each case is one or two sentences of steps, then a line "Expected: …"; separate cases with one blank line.',
      'Output only the cases, with no title, numbering, preamble or explanation. Leave out anything irreversible such as payment, deletion or sending.',
    ].join('\n'),
  );

/** Lets the user know a run finished while they were elsewhere: a badge on the toolbar icon and a system notification. */
async function notifyDone(s: ReturnType<typeof summarize>, aborted: boolean) {
  const bad = s.fail + s.error;
  try {
    await chrome.action.setBadgeBackgroundColor({ color: bad ? '#c62828' : '#1a7f37' });
    await chrome.action.setBadgeText({ text: aborted ? '' : bad ? String(bad) : 'OK' });
  } catch {
    // the badge is a nicety
  }
  if (aborted) return;
  try {
    await chrome.notifications.create({
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: t('자동 테스트 완료', 'Test run finished'),
      message: t(`PASS ${s.pass} · FAIL ${s.fail} · 오류/판정없음 ${s.error} · 중단 ${s.stopped}`, `PASS ${s.pass} · FAIL ${s.fail} · error/no verdict ${s.error} · stopped ${s.stopped}`),
    });
  } catch {
    // notifications may be unavailable or blocked
  }
}

function download(name: string, data: string, type: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

export function Automation({ settings, target, folders }: { settings: Settings; target: TargetTab; folders: FolderSource[] }) {
  const [text, setText] = useState('');
  const [startUrl, setStartUrl] = useState('');
  const [useStartUrl, setUseStartUrl] = useState(false);
  const [stopOnFail, setStopOnFail] = useState(false);
  const [results, setResults] = useState<CaseResult[]>([]);
  const [meta, setMeta] = useState<Meta>();
  const [history, setHistory] = useState<Run[]>([]);
  /** Index into history being viewed, or null for the live results. */
  const [viewing, setViewing] = useState<number | null>(null);
  const [previous, setPrevious] = useState<Run | undefined>();
  const [running, setRunning] = useState(false);
  const [busy, setBusy] = useState(runLock.busy);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [suggesting, setSuggesting] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const caseFileRef = useRef<HTMLInputElement>(null);
  const provider = activeProvider(settings);
  const tab = target.tab;

  useEffect(() => {
    chrome.storage.local.get(STORE_KEY).then((r) => {
      const s = r[STORE_KEY] as Stored | undefined;
      written.current = caseFields(s);
      if (s) {
        setText(typeof s.text === 'string' ? s.text : '');
        setStartUrl(typeof s.startUrl === 'string' ? s.startUrl : '');
        setUseStartUrl(!!s.useStartUrl);
        setStopOnFail(!!s.stopOnFail);
        if (s.results) setResults(s.results);
        if (s.meta) setMeta(s.meta);
        if (s.history) {
          setHistory(s.history);
          setPrevious(s.history[0]);
        }
      }
      setLoaded(true);
    });
    // The badge set by a finished run is cleared once the user looks at this tab.
    const clearBadge = () => {
      if (document.visibilityState === 'visible') chrome.action.setBadgeText({ text: '' }).catch(() => {});
    };
    clearBadge();
    document.addEventListener('visibilitychange', clearBadge);
    const unsubscribe = runLock.subscribe(setBusy);
    return () => {
      document.removeEventListener('visibilitychange', clearBadge);
      unsubscribe();
    };
  }, []);
  /** What is not saved yet; written at once when the panel closes so the last keystrokes are kept. */
  const unsaved = useRef<Stored | null>(null);
  /** The case fields this view last wrote, to tell its own writes from someone else's (a settings import). */
  const written = useRef('');
  const caseFields = (v: Partial<Stored> | undefined) => JSON.stringify([v?.text ?? '', v?.startUrl ?? '', !!v?.useStartUrl, !!v?.stopOnFail]);
  const save = (v: Stored) => {
    written.current = caseFields(v);
    chrome.storage.local.set({ [STORE_KEY]: v });
  };
  useEffect(() => {
    if (!loaded) return;
    unsaved.current = { text, startUrl, useStartUrl, stopOnFail, results, meta, history };
    const t = setTimeout(() => {
      if (unsaved.current) save(unsaved.current);
      unsaved.current = null;
    }, 300);
    return () => clearTimeout(t);
  }, [text, startUrl, useStartUrl, stopOnFail, results, meta, history, loaded]);
  // The view stays open while other tabs are used: cases imported from a backup show up here at once.
  useEffect(() => {
    const onChange = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      const next = changes[STORE_KEY]?.newValue as Stored | undefined;
      if (area !== 'local' || !next || caseFields(next) === written.current) return;
      written.current = caseFields(next);
      unsaved.current = null;
      setText(typeof next.text === 'string' ? next.text : '');
      setStartUrl(typeof next.startUrl === 'string' ? next.startUrl : '');
      setUseStartUrl(!!next.useStartUrl);
      setStopOnFail(!!next.stopOnFail);
    };
    chrome.storage.onChanged.addListener(onChange);
    return () => chrome.storage.onChanged.removeListener(onChange);
  }, []);
  useEffect(() => {
    const flush = () => {
      if (unsaved.current) save(unsaved.current);
      unsaved.current = null;
    };
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, []);

  const cases = parseCases(text);

  /** Runs all cases, or only the given one (rerun after a fix) keeping the other results. */
  const start = async (only?: CaseResult) => {
    setError('');
    if (!provider) return setError(t('설정 탭에서 먼저 모델을 연결하세요.', 'Connect a model in the Settings tab first.'));
    if (!tab?.id) return setError(t('대상 탭을 찾을 수 없습니다.', 'The target tab could not be found.'));
    const toRun = only ? [{ id: only.id, title: only.title, text: only.text }] : cases;
    if (!toRun.length) return setError(t('테스트 케이스를 입력하세요 (빈 줄로 구분).', 'Enter test cases (separated by blank lines).'));
    const directives = toRun.map((c) => readCaseDirectives(c.text));
    const invalid = directives.findIndex((c) => c.error);
    if (invalid >= 0) return setError(`${toRun[invalid].title} — ${directives[invalid].error}`);
    const url = useStartUrl ? startUrl.trim() : '';
    if (!url && !directives[0].startUrl && !isControllableUrl(tab.url)) return setError(t('현재 탭은 제어할 수 없는 페이지입니다. 시작 URL을 지정하거나 일반 웹페이지로 이동하세요.', 'The current tab cannot be controlled. Set a start URL or go to a normal web page.'));
    if (runLock.busy) return setError(t('채팅에서 AI가 실행 중입니다. 끝난 뒤 다시 시도하세요.', 'The AI is busy in the Chat tab. Try again when it has finished.'));
    const ctrl = new AbortController();
    abort.current = ctrl;
    runLock.set(true);
    setRunning(true);
    setOpen(null);
    // A local server answers with the model loaded in its own app; run (and label the report) with that one.
    const model = (await syncServedModel(provider)).provider;
    const m = only && meta ? meta : { model: `${model.name} · ${model.model}`, url: url || tab.url, startedAt: Date.now() };
    setMeta(m);
    setViewing(null);
    // The last finished full run is what a new run is compared against.
    if (!only) setPrevious(history[0]);
    let finalResults: CaseResult[] = [];
    try {
      finalResults = await runBatch({
        cases: toRun,
        provider: model,
        tabId: tab.id,
        folders,
        maxSteps: settings.maxSteps,
        attachPage: settings.autoAttachPage,
        startUrl: url || undefined,
        stopOnFail,
        sites: sitePolicy(settings),
        linkCheck: settings.linkCheck,
        signal: ctrl.signal,
        onUpdate: (rs) => (only ? setResults((prev) => prev.map((p) => rs.find((r) => r.id === p.id) ?? p)) : setResults(rs)),
      });
      if (!only && finalResults.some((r) => r.status !== 'pending'))
        setHistory((h) =>
          [{ meta: m, results: finalResults }, ...h].slice(0, MAX_HISTORY).map((run, i) => (i < KEEP_SHOTS ? run : { ...run, results: run.results.map((r) => ({ ...r, screenshot: undefined })) })),
        );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      runLock.set(false);
      setRunning(false);
      abort.current = null;
    }
    if (finalResults.length) notifyDone(summarize(finalResults), ctrl.signal.aborted);
  };

  const suggest = async () => {
    setError('');
    if (!provider) return setError(t('설정 탭에서 먼저 모델을 연결하세요.', 'Connect a model in the Settings tab first.'));
    if (!tab?.id || !isControllableUrl(tab.url)) return setError(t('일반 웹페이지 탭을 대상으로 선택하세요.', 'Pick a normal web page tab as the target.'));
    if (runLock.busy) return setError(t('다른 실행이 끝난 뒤 다시 시도하세요.', 'Try again when the other run has finished.'));
    const ctrl = new AbortController();
    abort.current = ctrl;
    runLock.set(true);
    setSuggesting(true);
    try {
      const model = (await syncServedModel(provider)).provider;
      const browser = new BrowserController(tab.id, ctrl.signal);
      const memo = {};
      const turn = await buildUserTurn({ browser, tabUrl: tab.url, attachPage: true, vision: !!model.vision, attachments: [], text: suggestPrompt(), memo });
      const history: ChatMessage[] = [{ role: 'user', content: turn.content, images: turn.images.length ? turn.images : undefined }];
      let answer = '';
      let err = '';
      await runAgent({
        client: createClient(model),
        // Suggesting cases only looks at the site: nothing is clicked, typed or submitted on the real page.
        ctx: { browser, folders: [], vision: !!model.vision, signal: ctrl.signal, memo, readOnly: true, sites: sitePolicy(settings), linkCheck: settings.linkCheck },
        history,
        maxSteps: 10,
        signal: ctrl.signal,
        onEvent: (e) => {
          if (e.type === 'assistant' && e.content) answer = e.content;
          if (e.type === 'done' && e.reason === 'error') err = e.error ?? t('오류', 'Error');
        },
      });
      if (err) setError(err);
      const body = answer.trim();
      if (body) setText((x) => (x.trim() ? `${x.trimEnd()}\n\n${body}` : body));
      else if (!err) setError(t('제안을 받지 못했습니다. 다시 시도하세요.', 'No suggestions came back. Try again.'));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      runLock.set(false);
      setSuggesting(false);
      abort.current = null;
    }
  };

  const shown = viewing != null && history[viewing] ? history[viewing] : { meta, results };
  const shownResults = shown.results;
  const sum = summarize(shownResults);
  const md = (images = false) => toMarkdown(shownResults, shown.meta ?? { model: provider?.model ?? '', startedAt: Date.now() }, { images });
  const playwright = () =>
    toPlaywright(
      shownResults.map((r) => {
        const text = shownText(r);
        const { startUrl, checks } = readCaseDirectives(text);
        return { title: r.title, text, status: statusLabel(r.status), verdict: r.verdict, startUrl: startUrl ? redactUrl(startUrl) : r.startUrl, steps: r.script ?? [], checks };
      }),
      shown.meta ?? { model: provider?.model ?? '', startedAt: Date.now() },
    );
  const compareWith = viewing != null ? history[viewing + 1] : previous;

  return (
    <div className="automation">
      <p className="hint small">
        {t(
          '테스트 케이스를 빈 줄로 구분해 적으면 AI가 대상 탭에서 하나씩 수행하고 PASS/FAIL을 판정합니다. 수행 중 생긴 오류 응답(4xx/5xx)과 페이지 JavaScript 오류, 실패 시점의 화면도 함께 기록됩니다. "@이름 = 값" 줄로 변수를 정의하고 {{이름}}으로 쓸 수 있습니다.',
          'Write test cases separated by blank lines; the AI performs them one by one on the target tab and judges PASS/FAIL. Error responses (4xx/5xx), page JavaScript errors and a screenshot of each failure are recorded too. Define variables with "@name = value" lines and use them as {{name}}.',
        )}
      </p>
      <div className="row tight">
        <span className="muted small">{t('예시:', 'Examples:')}</span>
        {templates().map((tpl) => (
          <button key={tpl.label} className="chip-btn" onClick={() => setText((x) => (x.trim() ? `${x.trimEnd()}\n\n${tpl.text}` : tpl.text))} disabled={running || suggesting}>
            {tpl.label}
          </button>
        ))}
        {suggesting ? (
          <button className="chip-btn" data-testid="auto-suggest-stop" onClick={() => abort.current?.abort()}>
            <span className="spinner" /> {t('제안 중… 중지', 'Suggesting… stop')}
          </button>
        ) : (
          <button className="chip-btn accent" data-testid="auto-suggest" onClick={suggest} disabled={running || busy} title={t('AI가 이 페이지를 둘러보고 테스트 케이스를 제안합니다', 'The AI looks around this page and suggests test cases')}>
            ✨ {t('AI 제안', 'AI suggestions')}
          </button>
        )}
        <span className="spacer" />
        <button className="ghost" data-testid="cases-export" onClick={() => download(`palinurus-cases-${Date.now()}.txt`, text, 'text/plain')} disabled={!text.trim()} title={t('케이스를 텍스트 파일로 저장 (API 키 없음, 공유용)', 'Save the cases as a text file (no API keys; for sharing)')}>
          {t('케이스 .txt', 'Cases .txt')}
        </button>
        <button className="ghost" onClick={() => caseFileRef.current?.click()} disabled={running || suggesting}>
          {t('불러오기', 'Load')}
        </button>
        <input
          ref={caseFileRef}
          type="file"
          accept=".txt,.md,text/plain,text/markdown"
          hidden
          data-testid="cases-import"
          onChange={async (e) => {
            const f = e.target.files?.[0];
            if (f) {
              const body = (await f.text()).trim();
              if (body) setText((x) => (x.trim() ? `${x.trimEnd()}\n\n${body}` : body));
            }
            e.target.value = '';
          }}
        />
      </div>
      <textarea
        data-testid="auto-cases"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={t(
          '로그인 폼에 test@example.com / 1234 를 입력하고 로그인 버튼을 눌러줘.\n기대 결과: 환영 메시지가 보인다.\n\n(빈 줄)\n\n다음 테스트 케이스…',
          'Enter test@example.com / 1234 in the login form and press the login button.\nExpected: a welcome message appears.\n\n(blank line)\n\nNext test case…',
        )}
        rows={8}
        disabled={running || suggesting}
      />
      <label className="check">
        <input type="checkbox" checked={useStartUrl} onChange={(e) => setUseStartUrl(e.target.checked)} disabled={running} data-testid="auto-use-url" />
        {t('케이스마다 이 URL에서 시작', 'Start every case from this URL')}
      </label>
      {useStartUrl && (
        <div className="row tight">
          <input data-testid="auto-url" value={startUrl} onChange={(e) => setStartUrl(e.target.value)} placeholder="https://…" disabled={running} />
          <button className="ghost" onClick={() => tab?.url && setStartUrl(tab.url)} disabled={running || !isControllableUrl(tab?.url)} title={t('현재 탭 주소 넣기', 'Use the current tab URL')}>
            {t('현재 탭', 'Current tab')}
          </button>
        </div>
      )}
      <label className="check">
        <input type="checkbox" checked={stopOnFail} onChange={(e) => setStopOnFail(e.target.checked)} disabled={running} data-testid="auto-stop-on-fail" />
        {t('실패하면 나머지 케이스는 실행하지 않기', 'Stop at the first failure')}
      </label>
      <div className="row">
        {running ? (
          <button className="danger" data-testid="auto-stop" onClick={() => abort.current?.abort()}>
            {t('중지', 'Stop')}
          </button>
        ) : (
          <button data-testid="auto-run" onClick={() => start()} disabled={busy || !cases.length}>
            ▶ {cases.length ? t(`${cases.length}개 케이스 실행`, `Run ${cases.length} case${cases.length === 1 ? '' : 's'}`) : t('실행', 'Run')}
          </button>
        )}
        <span className="muted small">
          {tab ? `${t('대상', 'Target')}: ${(tab.title || tab.url || '').slice(0, 40)}` : t('대상 탭 없음', 'No target tab')}
          {busy && !running ? ` · ${t('채팅 실행 중', 'chat is running')}` : ''}
        </span>
        <span className="spacer" />
        {history.length > 0 && !running && (
          <select
            data-testid="auto-history"
            value={viewing ?? 'live'}
            onChange={(e) => setViewing(e.target.value === 'live' ? null : Number(e.target.value))}
            title={t('이전 실행 결과 보기', 'View earlier runs')}
          >
            <option value="live">{t('최근 실행', 'Latest run')}</option>
            {history.map((h, i) => {
              const s = summarize(h.results);
              return (
                <option key={h.meta.startedAt} value={i}>
                  {new Date(h.meta.startedAt).toLocaleString()} · PASS {s.pass} / FAIL {s.fail}
                </option>
              );
            })}
          </select>
        )}
        {shownResults.length > 0 && !running && (
          <>
            <button
              className="ghost"
              data-testid="auto-copy"
              onClick={async () => {
                await navigator.clipboard.writeText(md());
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              }}
            >
              {copied ? t('복사됨', 'Copied') : t('Markdown 복사', 'Copy Markdown')}
            </button>
            <button className="ghost" onClick={() => download(`palinurus-tests-${Date.now()}.md`, md(true), 'text/markdown')}>
              .md
            </button>
            <button className="ghost" data-testid="auto-html" title={t('스크린샷이 포함된 보고서 한 파일', 'One-file report with screenshots')} onClick={() => download(`palinurus-tests-${Date.now()}.html`, toHTML(shownResults, shown.meta ?? { model: provider?.model ?? '', startedAt: Date.now() }), 'text/html')}>
              .html
            </button>
            <button className="ghost" onClick={() => download(`palinurus-tests-${Date.now()}.json`, toJSON(shownResults, shown.meta), 'application/json')}>
              .json
            </button>
            <button
              className="ghost"
              data-testid="auto-playwright"
              title={t('모델이 수행한 동작을 Playwright 테스트 코드로 저장 (모델 없이 CI에서 재실행)', 'Save what the model did as a Playwright test (replay in CI without a model)')}
              onClick={() => download(`palinurus-tests-${Date.now()}.spec.ts`, playwright(), 'text/plain')}
            >
              Playwright
            </button>
          </>
        )}
      </div>
      {error && <div className="attach-error">{error}</div>}
      {shownResults.length > 0 && (
        <div className="auto-summary" data-testid="auto-summary">
          <span className="pass">PASS {sum.pass}</span> · <span className="fail">FAIL {sum.fail}</span> · {t('오류/판정없음', 'error/no verdict')} {sum.error} · {t('중단', 'stopped')} {sum.stopped} / {t('총', 'total')} {sum.total}
          {compareWith && shownResults.some((r) => previousStatus(r, compareWith)) && <span className="muted"> · {t('이전 실행과 달라진 케이스가 있습니다', 'some cases differ from the previous run')}</span>}
        </div>
      )}
      <div className="auto-results">
        {shownResults.map((r, i) => (
          <div key={r.id} className={`card case ${r.status}`} data-testid="auto-case" data-status={r.status}>
            <div className="case-row">
              <button className="case-line" onClick={() => setOpen(open === r.id ? null : r.id)}>
                <span className={`badge-status ${r.status}`} data-testid="auto-status">
                  {r.status === 'running' ? <span className="spinner" /> : statusLabel(r.status)}
                </span>
                {previousStatus(r, compareWith) && (
                  <span className={`badge-status changed ${r.status}`} data-testid="auto-changed" title={t('이전 실행과 결과가 다릅니다', 'Differs from the previous run')}>
                    {t('이전', 'was')} {statusLabel(previousStatus(r, compareWith)!)}
                  </span>
                )}
                <span className="case-title">
                  {i + 1}. {r.title}
                </span>
                <small className="muted">
                  {r.steps ? t(`${r.steps}단계`, `${r.steps} steps`) : ''}
                  {r.secs ? ` · ${r.secs}s` : ''}
                </small>
              </button>
              {!running && viewing == null && r.status !== 'pending' && cases.some((c) => c.id === r.id && c.text === r.text) && (
                <button className="ghost rerun" data-testid="auto-rerun" onClick={() => start(r)} disabled={busy} title={t('이 케이스만 다시 실행', 'Rerun this case only')}>
                  ↻
                </button>
              )}
            </div>
            {(r.verdict || r.error || r.status === 'unknown') && (
              <div className="case-verdict">{r.verdict || r.error || t('모델이 "결과: PASS/FAIL" 줄을 적지 않았습니다. 답변을 펼쳐서 확인하세요.', 'The model did not write a "Result: PASS/FAIL" line. Expand the answer to check.')}</div>
            )}
            {r.screenshot && (
              <img
                className="case-shot"
                data-testid="auto-shot"
                src={r.screenshot}
                alt={t('마지막 화면', 'final screen')}
                title={t('실패 시점의 화면 — 클릭하면 크게 보기', 'The page when the case ended — click to enlarge')}
                onClick={() => openImage(r.screenshot!)}
              />
            )}
            {(r.netErrors.length > 0 || r.jsErrors.length > 0) && (
              <div className="case-evidence" data-testid="auto-evidence">
                {r.netErrors.length > 0 && <div>⚠ {t('실패한 요청', 'Failed requests')}: {r.netErrors.slice(0, 3).join(' / ')}{r.netErrors.length > 3 ? ` (+${r.netErrors.length - 3})` : ''}</div>}
                {r.jsErrors.length > 0 && <div>⚠ {t('JavaScript 오류', 'JavaScript errors')}: {r.jsErrors.slice(0, 2).join(' / ')}{r.jsErrors.length > 2 ? ` (+${r.jsErrors.length - 2})` : ''}</div>}
              </div>
            )}
            {open === r.id && (
              <div className="case-detail">
                <pre>{shownText(r)}</pre>
                {r.tools.length > 0 && <div className="muted small">{t('동작', 'Actions')}: {r.tools.join(' → ')}</div>}
                {r.toolErrors.length > 0 && <div className="small fail">{t('동작 오류', 'Action errors')}: {r.toolErrors.join(' / ')}</div>}
                {r.answer && <pre className="answer">{r.answer}</pre>}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
