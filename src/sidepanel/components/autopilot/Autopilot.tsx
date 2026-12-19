import { useCallback, useEffect, useRef, useState } from 'react';
import { runLock } from '../../../lib/agent/runlock';
import type { ConfirmKind } from '../../../lib/agent/tools';
import { loadAptitude, type AptitudeStore } from '../../../lib/aptitude/store';
import { draftPlan, listFromPage } from '../../../lib/autopilot/ai';
import { toCsv, toMarkdown } from '../../../lib/autopilot/export';
import { autopilotBlock, runSitePolicy } from '../../../lib/autopilot/gate';
import { newRun, retryFailed, retrySelected, runAutopilot, settleAfterClose } from '../../../lib/autopilot/runner';
import { deleteRun, deleteRunLog, listRuns, loadRun, saveRun, type RunMeta } from '../../../lib/autopilot/store';
import type { AutopilotRun } from '../../../lib/autopilot/types';
import { createWork } from '../../../lib/autopilot/work';
import { t } from '../../../lib/i18n';
import { DEFAULT_SAVE_REQUESTS } from '../../../lib/netruns/store';
import { syncServedModel } from '../../../lib/providers/served';
import { activeProvider, sitePolicy, type Settings } from '../../../lib/settings';
import { downloadText } from '../chatItems';
import type { ViewTarget } from '../../hooks';
import { AutopilotRunView, type PendingConfirm } from './AutopilotRunView';
import { AutopilotSetup, type StartInput } from './AutopilotSetup';

interface AutopilotProps {
  /** Whether this mode of the automation tab is the one shown. */
  visible: boolean;
  settings: Settings;
  target: ViewTarget;
  onViewRequests: (id: string) => void;
  onOpenModels: () => void;
}

const LIVE_STEPS = 8;
/** Makes a spreadsheet read the file as UTF-8. */
const CSV_BOM = '\uFEFF';
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const stamp = () => new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');

/** Autopilot: plan → progress → results, for one run at a time. */
export function Autopilot({ visible, settings, target, onViewRequests, onOpenModels }: AutopilotProps) {
  const provider = activeProvider(settings);
  const [aptitude, setAptitude] = useState<AptitudeStore>({});
  const [runs, setRuns] = useState<RunMeta[]>([]);
  const [run, setRun] = useState<AutopilotRun | null>(null);
  /** The plan screen is up although a run exists ("New job"). */
  const [composing, setComposing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState('');
  const [live, setLive] = useState<{ itemId: number; steps: string[] }>({ itemId: -1, steps: [] });
  const [pending, setPending] = useState<PendingConfirm | null>(null);
  const abort = useRef<AbortController | null>(null);

  const refreshRuns = useCallback(async () => {
    const list = await listRuns();
    setRuns(list);
    return list;
  }, []);

  useEffect(() => {
    // The newest run comes back as it was left: "37 / 200" and a button to go on.
    void refreshRuns()
      .then((list) => (list[0] ? loadRun(list[0].id) : null))
      .then(setRun, (e) => setError(errorText(e)));
    return () => abort.current?.abort();
  }, [refreshRuns]);

  useEffect(() => {
    // Read again whenever the screen comes up: the aptitude test may have been taken meanwhile.
    if (visible) void loadAptitude().then(setAptitude, () => setAptitude({}));
  }, [visible]);

  const block = autopilotBlock(aptitude, provider);

  /** Runs `job` as the one thing the panel is doing; `false` when something else already is. */
  const exclusive = async <T,>(job: (signal: AbortSignal) => Promise<T>): Promise<T | null> => {
    if (runLock.busy) {
      setError(t('다른 작업이 진행 중입니다. 끝난 뒤 다시 시도하세요.', 'Another run is in progress. Try again when it ends.'));
      return null;
    }
    const ctrl = new AbortController();
    abort.current = ctrl;
    runLock.set(true);
    setError('');
    try {
      return await job(ctrl.signal);
    } catch (e) {
      if (!ctrl.signal.aborted) setError(errorText(e));
      return null;
    } finally {
      runLock.set(false);
      abort.current = null;
    }
  };

  const askModel = async <T,>(job: (signal: AbortSignal) => Promise<T>): Promise<T | null> => {
    setAsking(true);
    try {
      return await exclusive(job);
    } finally {
      setAsking(false);
    }
  };

  /** Shows a risky click in the panel and waits for the user's answer; stopping the run answers no. */
  const askInPanel = (signal: AbortSignal) => (what: string, _kind: ConfirmKind, host?: string) =>
    new Promise<boolean>((resolve) => {
      if (signal.aborted) return resolve(false);
      const answer = (allow: boolean) => {
        signal.removeEventListener('abort', onAbort);
        setPending(null);
        resolve(allow);
      };
      const onAbort = () => answer(false);
      signal.addEventListener('abort', onAbort);
      setPending({ what, host, answer });
    });

  const launch = async (start: AutopilotRun) => {
    const tab = target.tab;
    if (!provider) return setError(t('먼저 설정에서 모델을 연결하세요.', 'Connect a model in Settings first.'));
    if (tab?.id == null) return setError(t('대상 탭이 없습니다.', 'There is no target tab.'));
    const tabId = tab.id;
    let began = false;
    setBusy(true);
    setLive({ itemId: -1, steps: [] });
    await exclusive(async (signal) => {
      const model = (await syncServedModel(provider)).provider;
      // Checked again at the moment of starting, against the model that will really answer.
      const why = autopilotBlock(await loadAptitude(), model);
      if (why) throw new Error(why);
      // The sites confirmed when the run was first started: going on from another tab does not widen them.
      const sites = runSitePolicy(start.sites, settings.siteLimit);
      if (!sites) throw new Error(t('움직일 사이트를 정할 수 없습니다. 웹 페이지가 열린 탭에서 시작하세요.', 'No site can be named. Start from a tab with a web page.'));
      // Only now does the plan screen give way: a start that was refused keeps what the user typed.
      began = true;
      setComposing(false);
      setRun(start);
      const work = createWork({
        tabId,
        provider: model,
        sites,
        saveRequestsMode: settings.saveRequests ?? DEFAULT_SAVE_REQUESTS,
        ask: askInPanel(signal),
        onStep: (itemId, label) => setLive((cur) => (cur.itemId === itemId ? { itemId, steps: [...cur.steps, label].slice(-LIVE_STEPS) } : { itemId, steps: [label] })),
      });
      setRun(await runAutopilot({ run: { ...start, model: model.model }, work, signal, save: saveRun, onUpdate: setRun }));
    });
    // Whatever broke the run off, nothing is being worked on any more.
    if (began) setRun((cur) => (cur ? settleAfterClose(cur) : cur));
    setPending(null);
    setBusy(false);
    await refreshRuns().catch(() => {
      /* the list is only a convenience; the run itself is saved */
    });
  };

  const start = (input: StartInput) => {
    void launch(newRun({ ...input, id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, now: Date.now(), model: provider?.model ?? '' }));
  };

  const requeue = async (next: AutopilotRun) => {
    await saveRun(next);
    await launch(next);
  };

  const guarded = (job: () => Promise<void>) => () => void job().catch((e) => setError(errorText(e)));

  const needs = <T,>(job: (p: NonNullable<typeof provider>, tab: { id: number; url?: string }, signal: AbortSignal) => Promise<T>) =>
    askModel((signal) => (provider && target.tab?.id != null ? job(provider, { id: target.tab.id, url: target.tab.url }, signal) : Promise.reject(new Error(t('모델과 대상 탭이 필요합니다.', 'A model and a target tab are needed.')))));
  const showSetup = !run || composing;

  return (
    <div className="ap" data-testid="autopilot">
      {error && (
        <div className="status bad ap-error" data-testid="ap-error" role="alert">
          {error}
        </div>
      )}
      {/* Kept mounted while a run is shown, so what was typed is still there for the next job. */}
      <div className="ap-pane" hidden={!showSetup}>
        {run && (
          <button className="link ap-back" data-testid="ap-back" onClick={() => setComposing(false)}>
            {t('‹ 지난 작업으로', '‹ Back to the last job')}
          </button>
        )}
        <AutopilotSetup
          settings={settings}
          tabUrl={target.tab?.url}
          block={block}
          busy={asking || busy}
          onOpenModels={onOpenModels}
          onDraft={(input) => needs((p, tab, signal) => draftPlan(p, tab, input, signal))}
          onList={(goal) => needs((p, tab, signal) => listFromPage(p, tab, goal, sitePolicy(settings), signal))}
          onStart={start}
        />
      </div>
      {run && !showSetup && (
        <div className="ap-pane">
          {runs.length > 1 && !busy && (
            <select className="ap-runs" data-testid="ap-runs" value={run.id} aria-label={t('지난 작업', 'Earlier jobs')} onChange={(e) => void loadRun(e.target.value).then((r) => r && setRun(r), (err) => setError(errorText(err)))}>
              {runs.map((m) => (
                <option key={m.id} value={m.id}>
                  {new Date(m.createdAt).toLocaleString()} · {m.finished}/{m.total} · {m.goal.slice(0, 40)}
                </option>
              ))}
            </select>
          )}
          <AutopilotRunView
            key={run.id}
            run={run}
            busy={busy}
            liveSteps={live.steps}
            pending={pending}
            onStop={() => abort.current?.abort()}
            onResume={() => void launch(run)}
            onRetryFailed={guarded(() => requeue(retryFailed(run)))}
            onRetrySelected={(ids) => guarded(() => requeue(retrySelected(run, ids)))()}
            onExportCsv={() => downloadText(`palinurus-autopilot-${stamp()}.csv`, `${CSV_BOM}${toCsv(run)}`, 'text/csv')}
            onCopyMarkdown={guarded(() => navigator.clipboard.writeText(toMarkdown(run)))}
            onDeleteLog={guarded(async () => {
              const next = await deleteRunLog(run.id);
              if (next) setRun(next);
            })}
            onDeleteAll={guarded(async () => {
              await deleteRun(run.id);
              const list = await refreshRuns();
              setRun(list[0] ? await loadRun(list[0].id) : null);
            })}
            onNew={() => setComposing(true)}
            onViewRequests={onViewRequests}
          />
        </div>
      )}
    </div>
  );
}
