import { useEffect, useRef, useState } from 'react';
import { runAgent } from '../../lib/agent/agent';
import { parseCases, runBatch, shownText, statusLabel, substituteVars, summarize, toHTML, toJSON, toMarkdown, type CaseResult } from '../../lib/agent/batch';
import { findSavedScripts } from '../../lib/agent/replay';
import { toPlaywright } from '../../lib/agent/steps';
import { readCaseDirectives } from '../../lib/agent/case-checks';
import { buildUserTurn } from '../../lib/agent/prompt';
import { runLock } from '../../lib/agent/runlock';
import {
  createSuite,
  deleteSuite,
  duplicateSuite,
  getActiveSuite,
  mergeExternalStoreUpdate,
  migrateAutomationStore,
  pendingSuiteWrite,
  renameSuite,
  selectSuite,
  suiteDefinitionsSignature,
  updateSuite,
  type AutomationStore,
  type AutomationSuite,
  type SuiteRun,
} from '../../lib/agent/suites';
import { BrowserController, isControllableUrl } from '../../lib/browser/actions';
import { redactUrl } from '../../lib/browser/network';
import { createClient, type ChatMessage } from '../../lib/providers';
import type { FolderSource } from '../../lib/files/store';
import { t } from '../../lib/i18n';
import { activeProvider, sitePolicy, type Settings } from '../../lib/settings';
import { syncServedModel } from '../../lib/providers/served';
import { loadVaultEntries } from '../../lib/vault/store';
import { identityHints } from '../../lib/identity/profile';
import { loadIdentityProfiles } from '../../lib/identity/store';
import type { TargetTab } from '../hooks';
import { suggestPrompt, templates } from './automationTemplates';
import { SuiteManager } from './SuiteManager';

const STORE_KEY = 'automation';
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
function previousStatus(r: CaseResult, prev?: SuiteRun): CaseResult['status'] | undefined {
  const p = prev?.results.find((x) => x.text === r.text);
  if (!p || p.status === r.status || !['pass', 'fail'].includes(p.status) || !['pass', 'fail'].includes(r.status)) return undefined;
  return p.status;
}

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

interface AutomationProps {
  /** Whether the automation tab is the one shown. */
  tabVisible: boolean;
  settings: Settings;
  target: TargetTab;
  folders: FolderSource[];
}

export function Automation({ tabVisible, settings, target, folders }: AutomationProps) {
  const [store, setStore] = useState<AutomationStore>(() => migrateAutomationStore(undefined));
  /** Index into active suite's history being viewed, or null for the live results. */
  const [viewing, setViewing] = useState<number | null>(null);
  const [previous, setPrevious] = useState<SuiteRun | undefined>();
  const [running, setRunning] = useState(false);
  const [busy, setBusy] = useState(runLock.busy);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [suggesting, setSuggesting] = useState(false);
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
    setOpen(null);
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
    const toRun = only ? [{ id: only.id, title: only.title, text: only.text }] : cases;
    if (!toRun.length) return setError(t('테스트 케이스를 입력하세요 (빈 줄로 구분).', 'Enter test cases (separated by blank lines).'));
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
    setOpen(null);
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
        folders,
        maxSteps: settings.stepLimit,
        attachPage: settings.autoAttachPage,
        startUrl: url || undefined,
        stopOnFail,
        sites: sitePolicy(settings),
        toolGroups: { qa: true, dev: false },
        vault,
        identity: identityHints((await loadIdentityProfiles().catch(() => null)) ?? []),
        // Skip suite-level setup-once when rerunning a single case.
        resetMode: only && suiteResetMode === 'setup-once' ? 'none' : suiteResetMode,
        setupCase: expandedSetup,
        replayScripts: replay ? savedScripts : undefined,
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
        ctx: { browser, folders: [], vision: !!model.vision, signal: ctrl.signal, memo, readOnly: true, sites: sitePolicy(settings), toolGroups: { qa: true, dev: false } },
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
        const tx = shownText(r);
        const { startUrl: caseStartUrl, checks } = readCaseDirectives(tx);
        return { title: r.title, text: tx, status: statusLabel(r.status), verdict: r.verdict, startUrl: caseStartUrl ? redactUrl(caseStartUrl) : r.startUrl, steps: r.script ?? [], checks };
      }),
      shown.meta ?? { model: provider?.model ?? '', startedAt: Date.now() },
    );
  const compareWith = viewing != null ? history[viewing + 1] : previous;

  return (
    <div className="automation">
      <SuiteManager
        suites={store.suites}
        active={active}
        disabled={running || suggesting}
        onSelect={handleSelectSuite}
        onCreate={() => {
          setStore((cur) => createSuite(cur));
          setViewing(null);
          setOpen(null);
          setError('');
          setPrevious(undefined);
        }}
        onRename={(name) => setStore((cur) => renameSuite(cur, getActiveSuite(cur).id, name))}
        onDuplicate={() => {
          setStore((cur) => duplicateSuite(cur, getActiveSuite(cur).id));
          setViewing(null);
          setOpen(null);
          setError('');
          setPrevious(undefined);
        }}
        onDelete={() => {
          setStore((cur) => {
            const next = deleteSuite(cur, getActiveSuite(cur).id);
            setPrevious(getActiveSuite(next).history?.[0]);
            return next;
          });
          setViewing(null);
          setOpen(null);
          setError('');
        }}
        onResetModeChange={(resetMode) => patchActive({ resetMode })}
        onSetupCaseChange={(setupCase) => patchActive({ setupCase })}
      />

      <p className="hint small">
        {t(
          '테스트 케이스를 빈 줄로 구분해 적으면 AI가 대상 탭에서 하나씩 수행하고 PASS/FAIL을 판정합니다. 수행 중 생긴 오류 응답(4xx/5xx)과 페이지 JavaScript 오류, 실패 시점의 화면도 함께 기록됩니다. "@이름 = 값" 줄로 변수를 정의하고 {{이름}}으로 쓸 수 있습니다.',
          'Write test cases separated by blank lines; the AI performs them one by one on the target tab and judges PASS/FAIL. Error responses (4xx/5xx), page JavaScript errors and a screenshot of each failure are recorded too. Define variables with "@name = value" lines and use them as {{name}}.',
        )}
      </p>
      <div className="row tight">
        <span className="muted small">{t('예시:', 'Examples:')}</span>
        {templates().map((tpl) => (
          <button
            key={tpl.label}
            className="chip-btn"
            onClick={() =>
              setStore((cur) => {
                const s = getActiveSuite(cur);
                return updateSuite(cur, s.id, { text: s.text.trim() ? `${s.text.trimEnd()}\n\n${tpl.text}` : tpl.text });
              })
            }
            disabled={running || suggesting}
          >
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
        <button className="ghost" data-testid="cases-export" onClick={() => download(`palinurus-${active.name.replace(/[^\w가-힣-]+/g, '_')}-${Date.now()}.txt`, text, 'text/plain')} disabled={!text.trim()} title={t('현재 스위트 케이스를 텍스트 파일로 저장 (API 키 없음, 공유용)', 'Save current suite cases as a text file (no API keys; for sharing)')}>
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
            const targetSuiteId = active.id;
            e.target.value = '';
            if (f) {
              const body = (await f.text()).trim();
              if (body) {
                setStore((cur) => {
                  const s = cur.suites.find((x) => x.id === targetSuiteId);
                  if (!s) return cur;
                  return updateSuite(cur, s.id, { text: s.text.trim() ? `${s.text.trimEnd()}\n\n${body}` : body });
                });
              }
            }
          }}
        />
      </div>
      <textarea
        data-testid="auto-cases"
        value={text}
        onChange={(e) => patchActive({ text: e.target.value })}
        placeholder={t(
          '로그인 폼에 test@example.com / 1234 를 입력하고 로그인 버튼을 눌러줘.\n기대 결과: 환영 메시지가 보인다.\n\n(빈 줄)\n\n다음 테스트 케이스…',
          'Enter test@example.com / 1234 in the login form and press the login button.\nExpected: a welcome message appears.\n\n(blank line)\n\nNext test case…',
        )}
        rows={8}
        disabled={running || suggesting}
      />
      <label className="check">
        <input type="checkbox" checked={useStartUrl} onChange={(e) => patchActive({ useStartUrl: e.target.checked })} disabled={running} data-testid="auto-use-url" />
        {t('케이스마다 이 URL에서 시작', 'Start every case from this URL')}
      </label>
      {useStartUrl && (
        <div className="row tight">
          <input data-testid="auto-url" value={startUrl} onChange={(e) => patchActive({ startUrl: e.target.value })} placeholder="https://…" disabled={running} />
          <button className="ghost" onClick={() => tab?.url && patchActive({ startUrl: tab.url })} disabled={running || !isControllableUrl(tab?.url)} title={t('현재 탭 주소 넣기', 'Use the current tab URL')}>
            {t('현재 탭', 'Current tab')}
          </button>
        </div>
      )}
      <label className="check">
        <input type="checkbox" checked={stopOnFail} onChange={(e) => patchActive({ stopOnFail: e.target.checked })} disabled={running} data-testid="auto-stop-on-fail" />
        {t('실패하면 나머지 케이스는 실행하지 않기', 'Stop at the first failure')}
      </label>
      <div className="row">
        {running ? (
          <button className="danger" data-testid="auto-stop" onClick={() => abort.current?.abort()}>
            {t('중지', 'Stop')}
          </button>
        ) : (
          <>
            <button data-testid="auto-run" onClick={() => start()} disabled={busy || !cases.length}>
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
                ⚡ {t('재실행 (LLM 없이)', 'Replay (no LLM)')}
              </button>
            )}
          </>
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
                {r.replayed && (
                  <span className="badge-status replay" data-testid="auto-replayed" title={t('LLM 없이 저장된 단계를 재실행했습니다', 'Replayed saved steps without LLM')}>
                    ⚡ {t('재실행', 'Replay')}
                  </span>
                )}
                {!r.replayed && r.replayFallback && (
                  <span className="badge-status changed" data-testid="auto-fallback" title={r.replayFallback}>
                    ↩ {t('LLM 폴백', 'LLM fallback')}
                  </span>
                )}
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
