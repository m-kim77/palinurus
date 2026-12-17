import { useEffect, useRef, useState } from 'react';
import { runAgent } from '../../lib/agent/agent';
import { forgetCaptures } from '../../lib/files/captures';
import { parseCases, runBatch, shownText, statusLabel, substituteVars, summarize, toHTML, toJSON, toMarkdown, type CaseResult } from '../../lib/agent/batch';
import { findSavedScripts } from '../../lib/agent/replay';
import { toPlaywright } from '../../lib/agent/steps';
import { readCaseDirectives } from '../../lib/agent/case-checks';
import { buildUserTurn } from '../../lib/agent/prompt';
import { runLock } from '../../lib/agent/runlock';
import {
  createSuite,
  deleteRuns,
  deleteSuite,
  duplicateSuite,
  getActiveSuite,
  mergeExternalStoreUpdate,
  migrateAutomationStore,
  pendingSuiteWrite,
  renameSuite,
  selectSuite,
  stripRunScreenshots,
  suiteDefinitionsSignature,
  updateSuite,
  type AutomationStore,
  type AutomationSuite,
  type ResetMode,
  type SuiteRun,
} from '../../lib/agent/suites';
import { BrowserController, isControllableUrl } from '../../lib/browser/actions';
import { maskedUrl } from '../../lib/mask';
import { createClient, type ChatMessage } from '../../lib/providers';
import type { FolderSource } from '../../lib/files/store';
import { t } from '../../lib/i18n';
import { reportAutomationBadge } from '../../lib/badge';
import { activeProvider, rawRequestSites, sitePolicy, type Settings } from '../../lib/settings';
import { syncServedModel } from '../../lib/providers/served';
import { loadVaultEntries } from '../../lib/vault/store';
import { identityHints } from '../../lib/identity/profile';
import { loadIdentityProfiles } from '../../lib/identity/store';
import type { ViewTarget } from '../hooks';
import { onRunEdit } from '../../lib/agent/run-edits';
import { DEFAULT_SAVE_REQUESTS } from '../../lib/netruns/store';
import { AutoResults } from './AutoResults';
import { withLf } from '../../lib/agent/case-options';
import { CaseList } from './CaseList';
import { suggestPrompt, templates } from './automationTemplates';
import { More } from './settings/fields';
import { SuiteManager } from './SuiteManager';

const STORE_KEY = 'automation';
const MAX_HISTORY = 20;
/** Runs that keep their failure screenshots (older ones keep only text). */
const KEEP_SHOTS = 3;

/** Lets the user know a run finished while they were elsewhere: a badge on the toolbar icon and a system notification. */
async function notifyDone(s: ReturnType<typeof summarize>, aborted: boolean) {
  const bad = s.fail + s.error;
  reportAutomationBadge(aborted ? null : { text: bad ? String(bad) : 'OK', color: bad ? '#c62828' : '#1a7f37' });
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

interface AutomationProps {
  /** Whether the automation tab is the one shown. */
  tabVisible: boolean;
  settings: Settings;
  target: ViewTarget;
  folders: FolderSource[];
  /** Opens the saved requests of a case in the developer tools view. */
  onViewRequests: (id: string) => void;
}

export function Automation({ tabVisible, settings, target, folders, onViewRequests }: AutomationProps) {
  const [store, setStore] = useState<AutomationStore>(() => migrateAutomationStore(undefined));
  /** Index into active suite's history being viewed, or null for the live results. */
  const [viewing, setViewing] = useState<number | null>(null);
  const [previous, setPrevious] = useState<SuiteRun | undefined>();
  const [running, setRunning] = useState(false);
  const [busy, setBusy] = useState(runLock.busy);
  const [error, setError] = useState('');
  /** Which of the two screens is up: writing cases, or reading results. A run brings up the results. */
  const [view, setView] = useState<'cases' | 'results'>('cases');
  /** The cases as one text to edit, or as a list with each case's own options. */
  const [caseMode, setCaseMode] = useState<'text' | 'list'>('text');
  const [loaded, setLoaded] = useState(false);
  const [suggesting, setSuggesting] = useState(false);
  const foldersNow = useRef(folders);
  foldersNow.current = folders;
  const runningRef = useRef(false);
  const abort = useRef<AbortController | null>(null);
  const caseFileRef = useRef<HTMLInputElement>(null);
  const provider = activeProvider(settings);
  const tab = target.tab;

  const active = getActiveSuite(store);
  const text = active.text;
  const startUrl = active.startUrl;
  const useStartUrl = active.useStartUrl;
  const stopOnFail = active.stopOnFail;
  const results = active.results ?? [];
  const meta = active.meta;
  const history = active.history ?? [];

  /** What is not saved yet; written at once when the panel closes so the last keystrokes are kept. */
  const unsaved = useRef<AutomationStore | null>(null);
  const persisted = useRef(store);
  const save = (v: AutomationStore) => {
    persisted.current = v;
    chrome.storage.local.set({ [STORE_KEY]: v });
  };

  useEffect(() => {
    chrome.storage.local.get(STORE_KEY).then((r) => {
      const migrated = migrateAutomationStore(r[STORE_KEY]);
      persisted.current = migrated;
      setStore(migrated);
      setPrevious(getActiveSuite(migrated).history?.[0]);
      setLoaded(true);
    });
    // The badge set by a finished run is cleared once the user looks at this tab.
    const clearBadge = () => {
      if (document.visibilityState === 'visible') reportAutomationBadge(null);
    };
    clearBadge();
    document.addEventListener('visibilitychange', clearBadge);
    const unsubscribe = runLock.subscribe(setBusy);
    return () => {
      document.removeEventListener('visibilitychange', clearBadge);
      unsubscribe();
    };
  }, []);

  // Runs deleted from the storage list in Settings: this view holds them in memory, so it makes the change.
  useEffect(
    () =>
      onRunEdit((edit) => {
        setViewing(null);
        setStore((cur) => (edit.kind === 'delete-runs' ? deleteRuns(cur, edit.runs) : stripRunScreenshots(cur, edit.runs)));
      }),
    [],
  );

  useEffect(() => {
    if (!loaded) return;
    unsaved.current = pendingSuiteWrite(store, persisted.current);
    if (!unsaved.current) return;
    const timer = setTimeout(() => {
      if (unsaved.current) save(unsaved.current);
      unsaved.current = null;
    }, 300);
    return () => clearTimeout(timer);
  }, [store, loaded]);

  // The view stays open while other tabs are used: cases/suites imported from a backup show up here at once,
  // while preserving in-memory run results/history, pending debounced edits, and never switching the active suite mid-run.
  useEffect(() => {
    const onChange = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      const nextRaw = changes[STORE_KEY]?.newValue;
      if (area !== 'local' || !nextRaw) return;
      const next = migrateAutomationStore(nextRaw);
      const savedDefinitions = suiteDefinitionsSignature(persisted.current);
      if (suiteDefinitionsSignature(next) === savedDefinitions) return;
      persisted.current = next;
      setStore((cur) => {
        const hasPendingEdit = suiteDefinitionsSignature(cur) !== savedDefinitions;
        const merged = mergeExternalStoreUpdate(cur, next, { hasPendingEdit, running: runningRef.current });
        unsaved.current = pendingSuiteWrite(merged, next);
        if (!runningRef.current && !hasPendingEdit) {
          setViewing(null);
          setPrevious(getActiveSuite(merged).history?.[0]);
        }
        return merged;
      });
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

  // Leaving the tab saves what was typed at once: a backup imported in Settings right after must
  // replace these cases, not be overwritten by them as a pending edit a moment later.
  useEffect(() => {
    if (tabVisible || !unsaved.current) return;
    save(unsaved.current);
    unsaved.current = null;
  }, [tabVisible]);

  const patchActive = (patch: Partial<AutomationSuite>) => {
    setStore((cur) => updateSuite(cur, getActiveSuite(cur).id, patch));
  };

  const handleSelectSuite = (id: string) => {
    setStore((cur) => {
      const next = selectSuite(cur, id);
      setPrevious(getActiveSuite(next).history?.[0]);
      return next;
    });
    setViewing(null);
    setError('');
  };

  const cases = parseCases(text);
  const savedScripts = findSavedScripts(results, history);
  const replayableCount = cases.filter((c) => savedScripts.has(c.text)).length;

  /** Runs all cases, or only the given one (rerun after a fix) keeping the other results. */
  const start = async (only?: CaseResult, replay = false) => {
    setError('');
    if (!replay && !provider) return setError(t('설정 탭에서 먼저 모델을 연결하세요.', 'Connect a model in the Settings tab first.'));
    if (!tab?.id) return setError(t('대상 탭을 찾을 수 없습니다.', 'The target tab could not be found.'));
    // A case run on its own keeps its options, except that "skip" does not apply to it.
    const own = only && cases.find((c) => c.id === only.id && c.text === only.text);
    const toRun = only ? [{ id: only.id, title: only.title, text: only.text, ...(own?.options ? { options: { ...own.options, skip: undefined } } : {}), ...(own?.optionError ? { optionError: own.optionError } : {}) }] : cases;
    if (!toRun.length) return setError(t('테스트 케이스를 입력하세요 (빈 줄로 구분).', 'Enter test cases (separated by blank lines).'));
    const badOption = toRun.find((c) => c.optionError);
    if (badOption) return setError(`${badOption.title} — ${badOption.optionError}`);
    if (!only && toRun.every((c) => c.options?.skip)) return setError(t('모든 케이스가 건너뛰기로 되어 있습니다.', 'Every case is set to skip.'));
    const directives = toRun.map((c) => readCaseDirectives(c.text));
    const invalid = directives.findIndex((c) => c.error);
    if (invalid >= 0) return setError(`${toRun[invalid].title} — ${directives[invalid].error}`);
    const runSetupOnce = !only && active.resetMode === 'setup-once' && !!active.setupCase.trim();
    const expandedSetup = runSetupOnce ? substituteVars(active.setupCase.trim(), active.text) : '';
    const setupDirectives = runSetupOnce ? readCaseDirectives(expandedSetup) : undefined;
    if (setupDirectives?.error) return setError(`${t('준비 케이스', 'Setup case')} — ${setupDirectives.error}`);
    const url = useStartUrl ? startUrl.trim() : '';
    const firstStartUrl = runSetupOnce ? setupDirectives?.startUrl : directives[0].startUrl;
    if (!url && !firstStartUrl && !isControllableUrl(tab.url)) {
      return setError(t('현재 탭은 제어할 수 없는 페이지입니다. 시작 URL을 지정하거나 일반 웹페이지로 이동하세요.', 'The current tab cannot be controlled. Set a start URL or go to a normal web page.'));
    }
    if (runLock.busy) return setError(t('채팅에서 AI가 실행 중입니다. 끝난 뒤 다시 시도하세요.', 'The AI is busy in the Chat tab. Try again when it has finished.'));

    if (unsaved.current) {
      save(unsaved.current);
      unsaved.current = null;
    }
    const suiteId = active.id;
    const suiteResetMode = active.resetMode;
    const ctrl = new AbortController();
    abort.current = ctrl;
    runLock.set(true);
    runningRef.current = true;
    setRunning(true);
    setView('results');
    let finalResults: CaseResult[] = [];
    try {
      // A local server answers with the model loaded in its own app; run (and label the report) with that one.
      // Skip contacting local server on pure LLM-free replay when every case has saved steps (still pass provider for fallback).
      const allHaveScripts = replay && toRun.every((c) => savedScripts.has(c.text));
      const model = provider ? (allHaveScripts ? provider : (await syncServedModel(provider)).provider) : undefined;
      const vault = (await loadVaultEntries().catch(() => null)) ?? undefined;
      const modelLabel = replay
        ? model
          ? `${t('재실행', 'Replay')} (${model.name} · ${model.model})`
          : t('재실행 (LLM 없음)', 'Replay (no LLM)')
        : `${model!.name} · ${model!.model}`;
      const m = only && meta ? meta : { model: modelLabel, url: url || tab.url, startedAt: Date.now() };
      setStore((cur) => updateSuite(cur, suiteId, { meta: m }));
      setViewing(null);
      // The last finished full run is what a new run is compared against.
      if (!only) setPrevious(history[0]);
      finalResults = await runBatch({
        cases: toRun,
        provider: model,
        tabId: tab.id,
        folders: () => foldersNow.current,
        maxSteps: settings.stepLimit,
        attachPage: settings.autoAttachPage,
        startUrl: url || undefined,
        stopOnFail,
        sites: sitePolicy(settings),
        toolGroups: { qa: true, dev: false },
        rawRequestSites: rawRequestSites(settings),
        pageDetail: settings.pageDetail,
        vault,
        identity: identityHints((await loadIdentityProfiles().catch(() => null)) ?? []),
        // Skip suite-level setup-once when rerunning a single case.
        resetMode: only && suiteResetMode === 'setup-once' ? 'none' : suiteResetMode,
        setupCase: expandedSetup,
        replayScripts: replay ? savedScripts : undefined,
        saveRequests: settings.saveRequests ?? DEFAULT_SAVE_REQUESTS,
        suiteName: active.name,
        signal: ctrl.signal,
        onUpdate: (rs) =>
          setStore((cur) => {
            const targetSuite = cur.suites.find((s) => s.id === suiteId);
            if (!targetSuite) return cur;
            const nextResults = only ? (targetSuite.results ?? []).map((p) => rs.find((r) => r.id === p.id) ?? p) : rs;
            return updateSuite(cur, suiteId, { results: nextResults });
          }),
      });
      if (!only && finalResults.some((r) => r.status !== 'pending')) {
        setStore((cur) => {
          const targetSuite = cur.suites.find((s) => s.id === suiteId);
          if (!targetSuite) return cur;
          const nextHistory = [{ meta: m, results: finalResults }, ...(targetSuite.history ?? [])]
            .slice(0, MAX_HISTORY)
            .map((run, i) => (i < KEEP_SHOTS ? run : { ...run, results: run.results.map((r) => ({ ...r, screenshot: undefined })) }));
          return updateSuite(cur, suiteId, { history: nextHistory });
        });
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      runLock.set(false);
      runningRef.current = false;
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
    const suiteId = active.id;
    const ctrl = new AbortController();
    abort.current = ctrl;
    runLock.set(true);
    setSuggesting(true);
    try {
      const model = (await syncServedModel(provider)).provider;
      const browser = new BrowserController(tab.id, ctrl.signal);
      const memo = {};
      const turn = await buildUserTurn({ browser, tabUrl: tab.url, attachPage: true, vision: !!model.vision, attachments: [], text: suggestPrompt(), memo });
      const hist: ChatMessage[] = [{ role: 'user', content: turn.content, images: turn.images.length ? turn.images : undefined }];
      let answer = '';
      let err = '';
      await runAgent({
        client: createClient(model),
        // Suggesting cases only looks at the site: nothing is clicked, typed or submitted on the real page.
        ctx: { browser, vision: !!model.vision, signal: ctrl.signal, memo, readOnly: true, sites: sitePolicy(settings), toolGroups: { qa: true, dev: false } },
        history: hist,
        maxSteps: 10,
        signal: ctrl.signal,
        onEvent: (e) => {
          if (e.type === 'assistant' && e.content) answer = e.content;
          if (e.type === 'done' && e.reason === 'error') err = e.error ?? t('오류', 'Error');
        },
      });
      if (err) setError(err);
      const body = answer.trim();
      if (body) {
        setStore((cur) => {
          const s = cur.suites.find((x) => x.id === suiteId);
          if (!s) return cur;
          return updateSuite(cur, suiteId, { text: s.text.trim() ? `${s.text.trimEnd()}\n\n${body}` : body });
        });
      } else if (!err) setError(t('제안을 받지 못했습니다. 다시 시도하세요.', 'No suggestions came back. Try again.'));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      forgetCaptures(undefined);
      runLock.set(false);
      setSuggesting(false);
      abort.current = null;
    }
  };

  const shown = viewing != null && history[viewing] ? history[viewing] : { meta, results };
  const shownResults = shown.results;
  const shownMeta = shown.meta ?? { model: provider?.model ?? '', startedAt: Date.now() };
  const md = (images = false) => toMarkdown(shownResults, shownMeta, { images });
  const playwright = () =>
    toPlaywright(
      shownResults.map((r) => {
        const tx = shownText(r);
        const { startUrl: caseStartUrl, checks } = readCaseDirectives(tx);
        return { title: r.title, text: tx, status: statusLabel(r.status), verdict: r.verdict, startUrl: caseStartUrl ? maskedUrl(caseStartUrl) : r.startUrl, steps: r.script ?? [], checks };
      }),
      shownMeta,
    );
  const compareWith = viewing != null ? history[viewing + 1] : previous;
  const stamp = () => Date.now();
  const resetSuiteView = () => {
    setViewing(null);
    setError('');
  };
  const appendCases = (body: string, suiteId: string) =>
    setStore((cur) => {
      const s = cur.suites.find((x) => x.id === suiteId);
      if (!s) return cur;
      return updateSuite(cur, s.id, { text: s.text.trim() ? `${s.text.trimEnd()}\n\n${body}` : body });
    });
  const locked = running || suggesting;
  const optionSummary = [
    useStartUrl && startUrl.trim() ? t('시작 주소 지정', 'start URL set') : '',
    stopOnFail ? t('실패하면 중단', 'stops at a failure') : '',
    active.resetMode === 'clear-site-data' ? t('사이트 데이터 비우기', 'clears site data') : active.resetMode === 'setup-once' ? t('준비 케이스', 'setup case') : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const done = summarize(results);

  return (
    <div className="automation">
      <div className="seg auto-seg" role="group" aria-label={t('자동화 화면', 'Automation view')}>
        <button aria-pressed={view === 'cases'} className={view === 'cases' ? 'on' : ''} data-testid="auto-view-cases" onClick={() => setView('cases')}>
          {t('케이스', 'Cases')}
          {cases.length ? ` ${cases.length}` : ''}
        </button>
        <button aria-pressed={view === 'results'} className={view === 'results' ? 'on' : ''} data-testid="auto-view-results" onClick={() => setView('results')}>
          {t('결과', 'Results')}
          {running ? <span className="spinner seg-spin" /> : results.length ? ` ${done.pass}/${done.total}` : ''}
        </button>
      </div>

      <div className="auto-view cases" hidden={view !== 'cases'}>
        <SuiteManager
          suites={store.suites}
          active={active}
          disabled={locked}
          onSelect={handleSelectSuite}
          onCreate={() => {
            setStore((cur) => createSuite(cur));
            resetSuiteView();
            setPrevious(undefined);
          }}
          onRename={(name) => setStore((cur) => renameSuite(cur, getActiveSuite(cur).id, name))}
          onDuplicate={() => {
            setStore((cur) => duplicateSuite(cur, getActiveSuite(cur).id));
            resetSuiteView();
            setPrevious(undefined);
          }}
          onDelete={() => {
            setStore((cur) => {
              const next = deleteSuite(cur, getActiveSuite(cur).id);
              setPrevious(getActiveSuite(next).history?.[0]);
              return next;
            });
            resetSuiteView();
          }}
          menuExtra={
            <>
              <button className="ghost" data-testid="cases-export" onClick={() => download(`palinurus-${active.name.replace(/[^\w가-힣-]+/g, '_')}-${stamp()}.txt`, text, 'text/plain')} disabled={!text.trim()} title={t('현재 스위트 케이스를 텍스트 파일로 저장 (API 키 없음, 공유용)', 'Save current suite cases as a text file (no API keys; for sharing)')}>
                {t('케이스를 .txt로 저장', 'Save cases as .txt')}
              </button>
              <button className="ghost" onClick={() => caseFileRef.current?.click()} disabled={locked}>
                {t('케이스 파일 불러오기', 'Load a cases file')}
              </button>
            </>
          }
        >
          {suggesting ? (
            <button className="ghost" data-testid="auto-suggest-stop" onClick={() => abort.current?.abort()}>
              <span className="spinner" /> {t('중지', 'Stop')}
            </button>
          ) : (
            <button className="ghost" data-testid="auto-suggest" onClick={suggest} disabled={running || busy} title={t('AI가 지금 보이는 페이지를 둘러보고 테스트 케이스를 제안합니다', 'The AI looks around the page on screen and suggests test cases')}>
              {t('AI 제안', 'AI suggestions')}
            </button>
          )}
        </SuiteManager>
        <input
          ref={caseFileRef}
          type="file"
          accept=".txt,.md,text/plain,text/markdown"
          hidden
          data-testid="cases-import"
          onChange={async (e) => {
            const f = e.target.files?.[0];
            const targetSuiteId = active.id;
            e.target.value = '';
            if (!f) return;
            const body = withLf(await f.text()).trim();
            if (body) appendCases(body, targetSuiteId);
          }}
        />
        <div className="case-mode">
          <div className="seg" role="group" aria-label={t('케이스 보기', 'Case view')}>
            <button aria-pressed={caseMode === 'text'} className={caseMode === 'text' ? 'on' : ''} onClick={() => setCaseMode('text')} data-testid="auto-cases-mode-text">
              {t('글', 'Text')}
            </button>
            <button aria-pressed={caseMode === 'list'} className={caseMode === 'list' ? 'on' : ''} onClick={() => setCaseMode('list')} data-testid="auto-cases-mode-list">
              {t('목록·케이스별 옵션', 'List · per-case options')}
            </button>
          </div>
        </div>
        {caseMode === 'list' && <CaseList text={text} cases={cases} suiteStartUrl={useStartUrl ? startUrl.trim() : ''} suiteReset={active.resetMode} disabled={locked} onChange={(next) => patchActive({ text: next })} />}
        <textarea
          className="auto-editor"
          hidden={caseMode !== 'text'}
          data-testid="auto-cases"
          value={text}
          onChange={(e) => patchActive({ text: e.target.value })}
          placeholder={t(
            '로그인 폼에 test@example.com / 1234 를 입력하고 로그인 버튼을 눌러줘.\n기대 결과: 환영 메시지가 보인다.\n\n(빈 줄)\n\n다음 테스트 케이스…',
            'Enter test@example.com / 1234 in the login form and press the login button.\nExpected: a welcome message appears.\n\n(blank line)\n\nNext test case…',
          )}
          disabled={locked}
        />
        <div className="auto-examples" hidden={caseMode !== 'text'}>
          <span className="muted small">{t('예시 넣기:', 'Add an example:')}</span>
          {templates().map((tpl) => (
            <button key={tpl.label} className="chip-btn" onClick={() => appendCases(tpl.text, active.id)} disabled={locked}>
              {tpl.label}
            </button>
          ))}
        </div>
        <details className="opts" data-testid="auto-options">
          <summary>
            {t('실행 옵션', 'Run options')}
            {optionSummary && <span className="muted small opts-summary"> · {optionSummary}</span>}
          </summary>
          <div className="opts-body">
            <label className="check">
              <input type="checkbox" checked={useStartUrl} onChange={(e) => patchActive({ useStartUrl: e.target.checked })} disabled={running} data-testid="auto-use-url" />
              <span className="check-text">{t('케이스마다 이 주소에서 시작', 'Start every case from this URL')}</span>
            </label>
            {useStartUrl && (
              <div className="row tight opt-url">
                <input data-testid="auto-url" value={startUrl} onChange={(e) => patchActive({ startUrl: e.target.value })} placeholder="https://…" disabled={running} />
                <button className="ghost" onClick={() => tab?.url && patchActive({ startUrl: tab.url })} disabled={running || !isControllableUrl(tab?.url)} title={t('현재 탭 주소 넣기', 'Use the current tab URL')}>
                  {t('현재 탭', 'Current tab')}
                </button>
              </div>
            )}
            <label className="check">
              <input type="checkbox" checked={stopOnFail} onChange={(e) => patchActive({ stopOnFail: e.target.checked })} disabled={running} data-testid="auto-stop-on-fail" />
              <span className="check-text">{t('실패하면 나머지는 실행하지 않기', 'Stop at the first failure')}</span>
            </label>
            <label className="field">
              <span>{t('케이스 전 초기화', 'Before each case')}</span>
              <select data-testid="auto-reset-mode" value={active.resetMode} disabled={locked} onChange={(e) => patchActive({ resetMode: e.target.value as ResetMode })}>
                <option value="none">{t('없음 (브라우저 상태 유지)', 'None (keep state)')}</option>
                <option value="clear-site-data">{t('사이트 데이터 비우기 (쿠키·스토리지)', 'Clear site data (cookies & storage)')}</option>
                <option value="setup-once">{t('스위트 시작 시 준비 케이스 1회 실행', 'Run setup case once at suite start')}</option>
              </select>
            </label>
            {active.resetMode === 'setup-once' && (
              <textarea
                className="suite-setup-input"
                data-testid="auto-setup-case"
                rows={2}
                disabled={locked}
                value={active.setupCase}
                onChange={(e) => patchActive({ setupCase: e.target.value })}
                placeholder={t(
                  '스위트 시작 시 1회 실행할 준비 단계 (예: {{vault:login_email}} / {{vault:login_pw}} 로 로그인한다)',
                  'Setup step run once before cases (e.g. Sign in using {{vault:login_email}} / {{vault:login_pw}})',
                )}
              />
            )}
          </div>
        </details>
        <More>
          {t(
            '테스트 케이스를 빈 줄로 구분해 적으면 AI가 대상 탭에서 하나씩 수행하고 PASS/FAIL을 판정합니다. 수행 중 생긴 오류 응답(4xx/5xx)과 페이지 JavaScript 오류, 실패 시점의 화면도 함께 기록됩니다. "@이름 = 값" 줄로 변수를 정의하고 {{이름}}으로 쓸 수 있습니다.',
            'Write test cases separated by blank lines; the AI performs them one by one on the target tab and judges PASS/FAIL. Error responses (4xx/5xx), page JavaScript errors and a screenshot of each failure are recorded too. Define variables with "@name = value" lines and use them as {{name}}.',
          )}
        </More>
      </div>

      <div className="auto-view results" hidden={view !== 'results'}>
        <AutoResults
          key={`${active.id}:${viewing ?? 'live'}`}
          results={shownResults}
          meta={shown.meta}
          history={history}
          viewing={viewing}
          onView={setViewing}
          compareWith={compareWith}
          running={running}
          busy={busy}
          canRerun={(r) => cases.some((c) => c.id === r.id && c.text === r.text)}
          onRerun={(r) => start(r)}
          onViewRequests={onViewRequests}
          exports={{
            copyMarkdown: () => navigator.clipboard.writeText(md()),
            markdown: () => download(`palinurus-tests-${stamp()}.md`, md(true), 'text/markdown'),
            html: () => download(`palinurus-tests-${stamp()}.html`, toHTML(shownResults, shownMeta), 'text/html'),
            json: () => download(`palinurus-tests-${stamp()}.json`, toJSON(shownResults, shown.meta), 'application/json'),
            playwright: () => download(`palinurus-tests-${stamp()}.spec.ts`, playwright(), 'text/plain'),
          }}
        />
      </div>

      <div className="auto-bar">
        {error && (
          <div className="status bad" data-testid="auto-error">
            {error}
          </div>
        )}
        <div className="row tight">
          {running ? (
            <button className="danger grow" data-testid="auto-stop" onClick={() => abort.current?.abort()}>
              ■ {t('중지', 'Stop')}
            </button>
          ) : (
            <>
              <button className="grow run" data-testid="auto-run" onClick={() => start()} disabled={busy || !cases.length}>
                ▶ {cases.length ? t(`${cases.length}개 케이스 실행`, `Run ${cases.length} case${cases.length === 1 ? '' : 's'}`) : t('실행', 'Run')}
              </button>
              {replayableCount > 0 && (
                <button
                  className="ghost"
                  data-testid="auto-replay"
                  onClick={() => start(undefined, true)}
                  disabled={busy || !cases.length}
                  title={t(
                    `이전에 통과한 단계(${replayableCount}/${cases.length}개)를 LLM 없이 바로 재실행합니다. 요소를 찾지 못하면 LLM으로 자동 폴백합니다.`,
                    `Replay previously passed steps (${replayableCount}/${cases.length}) without calling the LLM. Automatically falls back to the LLM if an element is missing.`,
                  )}
                >
                  {t('모델 없이 재실행', 'Replay without a model')}
                </button>
              )}
            </>
          )}
        </div>
        <div className="muted small ell">
          {tab ? `${t('대상', 'Target')}: ${tab.title || tab.url || ''}` : t('대상 탭 없음', 'No target tab')}
          {busy && !running ? ` · ${t('채팅 실행 중', 'chat is running')}` : ''}
        </div>
      </div>
    </div>
  );
}
