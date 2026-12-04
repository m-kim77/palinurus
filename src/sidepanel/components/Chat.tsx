import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import type { AgentEvent, StepStatus } from '../../lib/agent/agent';
import { runTask } from '../../lib/agent/split';
import { buildUserTurn, type Attachment } from '../../lib/agent/prompt';
import { runLock } from '../../lib/agent/runlock';
import { toCSV, toMarkdownTable, type TableData } from '../../lib/agent/table';
import { maskSecrets, toPlaywright, type ScriptCase, type Step } from '../../lib/agent/steps';
import { describeCall } from '../../lib/agent/tools';
import { parseMarkdown, type Block, type Inline } from '../../lib/web/markdown';
import { isControllableUrl } from '../../lib/browser/actions';
import type { SnapshotMemo } from '../../lib/browser/delta';
import { aliasFor, TabScope } from '../../lib/browser/tabscope';
import type { ConfirmKind, ToolContext } from '../../lib/agent/tools';
import { fileToDataUrl, formatSize, isImageFile, isProbablyText, readTextFile, type FolderSource } from '../../lib/files/store';
import { createClient, type ChatMessage } from '../../lib/providers';
import { servedNote, syncServedModel } from '../../lib/providers/served';
import { t, t as i18n } from '../../lib/i18n';
import { activeProvider, effectiveQuickPrompts, sitePolicy, webEnabled, webToolOptions, type Settings } from '../../lib/settings';
import { useTabList, type TargetTab } from '../hooks';

type UIItem =
  | { id: number; kind: 'user'; text: string; attachments: string[]; url?: string; tab?: string }
  | { id: number; kind: 'assistant'; text: string; reasoning?: string }
  | { id: number; kind: 'tool'; label: string; status: 'running' | 'ok' | 'error'; detail?: string; ms?: number; llmMs?: number; step?: Step; sources?: Source[] }
  | { id: number; kind: 'error'; text: string }
  | { id: number; kind: 'info'; text: string }
  | { id: number; kind: 'plan'; steps: { text: string; status: StepStatus; note?: string }[] }
  | ({ id: number; kind: 'table' } & TableData);

type Source = { title: string; url: string; date?: string };

let uid = 1;

/** Each user request as one Playwright test made of the browser actions that followed it. */
export function chatToPlaywright(items: UIItem[], model?: string, secrets: Iterable<string> = []): string {
  const cases: ScriptCase[] = [];
  for (const it of items) {
    if (it.kind === 'user') cases.push({ title: it.text.split('\n')[0].slice(0, 80), text: it.text, status: '', verdict: '', startUrl: it.url, startTab: it.tab, steps: [] });
    else if (it.kind === 'tool' && it.step && cases.length) cases[cases.length - 1].steps.push(it.step);
  }
  // Values typed into password-like fields stay out of the file, also where the request itself names them.
  return maskSecrets(toPlaywright(cases, { model: model ?? '', startedAt: Date.now() }), secrets);
}

function downloadText(name: string, data: string, type: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

/** The conversation as Markdown (what the user saw, not the raw model history). */
export function chatToMarkdown(items: UIItem[], model?: string, secrets: Iterable<string> = []): string {
  const out = [t('# Palinurus 대화', '# Palinurus chat'), '', `- ${new Date().toLocaleString()}${model ? ` · ${model}` : ''}`, ''];
  for (const it of items) {
    switch (it.kind) {
      case 'user':
        out.push(`**${t('사용자', 'User')}:** ${it.text}${it.attachments.length ? ` (${t('첨부', 'attachments')}: ${it.attachments.join(', ')})` : ''}`, '');
        break;
      case 'assistant':
        out.push(`**AI:** ${it.text}`, '');
        break;
      case 'tool':
        out.push(`- ${it.status === 'error' ? '✕' : '✓'} ${it.label}${it.ms != null ? ` (${(it.ms / 1000).toFixed(1)}s)` : ''}`);
        for (const src of it.sources ?? []) out.push(`  - [${src.title.replace(/[[\]]/g, '')}](${src.url})`);
        break;
      case 'table':
        out.push('', toMarkdownTable(it), '');
        break;
      case 'error':
        out.push(`> ${t('오류', 'Error')}: ${it.text}`, '');
        break;
      case 'info':
        out.push(`_${it.text}_`, '');
        break;
      case 'plan':
        out.push(`**${t('계획', 'Plan')}:**`, '');
        it.steps.forEach((st, i) => {
          out.push(`${i + 1}. ${st.status === 'done' ? '✓' : st.status === 'failed' ? '✕' : '○'} ${st.text}${st.note ? ` — ${st.note}` : ''}`);
        });
        out.push('');
        break;
    }
  }
  return maskSecrets(out.join('\n'), secrets);
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export function useChat(settings: Settings | null, target: TargetTab, folders: FolderSource[]) {
  const [items, setItems] = useState<UIItem[]>([]);
  const [pending, setPending] = useState<{ what: string; kind: ConfirmKind; answer: (ok: boolean) => void } | null>(null);
  const [running, setRunning] = useState(false);
  const [thinking, setThinking] = useState(false);
  const [locked, setLocked] = useState(runLock.busy);
  useEffect(() => runLock.subscribe(setLocked), []);
  const history = useRef<ChatMessage[]>([]);
  const memo = useRef<SnapshotMemo>({});
  const abort = useRef<AbortController | null>(null);
  /** The tab the agent last worked in, so the next request continues there. */
  const lastTabId = useRef<number | null>(null);
  /** T1, T2… for this chat's tabs. */
  const aliases = useRef(new Map<number, number>());
  /** lastTabId as state, for the header (it changes when the AI switches tabs mid-run). */
  const [currentTab, setCurrentTab] = useState<number | null>(null);

  const push = (item: DistributiveOmit<UIItem, 'id'>) => {
    const id = uid++;
    setItems((xs) => [...xs, { ...item, id } as UIItem]);
    return id;
  };
  const patch = (id: number, p: Partial<UIItem>) => setItems((xs) => xs.map((x) => (x.id === id ? ({ ...x, ...p } as UIItem) : x)));

  /** Values typed into password-like fields in this chat, masked in its exports. In memory only. */
  const secrets = useRef(new Set<string>());

  const reset = () => {
    abort.current?.abort();
    history.current = [];
    memo.current = {};
    lastTabId.current = null;
    setCurrentTab(null);
    aliases.current = new Map();
    secrets.current = new Set();
    // A tab the chat took by itself is let go; tabs the user picked stay picked.
    if (target.scopeBy === 'chat') target.setScope([], 'chat');
    setItems([]);
  };

  const alias = (id: number) => aliasFor(aliases.current, id);

  const stop = () => abort.current?.abort();

  const send = async (text: string, attachments: Attachment[]) => {
    if (!settings || running) return;
    if (runLock.busy) {
      push({ kind: 'error', text: t('자동화 탭에서 테스트가 실행 중입니다. 끝난 뒤 보내세요.', 'A test run is in progress in the Automation tab. Send again when it has finished.') });
      return;
    }
    const saved = activeProvider(settings);
    if (!saved) {
      push({ kind: 'error', text: t('설정 탭에서 먼저 모델을 연결하세요.', 'Connect a model in the Settings tab first.') });
      return;
    }
    // The chat keeps working in its own tabs whichever tab the user looks at. With none picked,
    // it takes the tab being viewed now and keeps it until New chat.
    let ids = target.scopeIds;
    if (!ids.length) {
      if (!target.viewing?.id) {
        push({ kind: 'error', text: t('대상 탭을 찾을 수 없습니다.', 'The target tab could not be found.') });
        return;
      }
      ids = [target.viewing.id];
      target.setScope(ids, 'chat');
    }
    const startId = lastTabId.current != null && ids.includes(lastTabId.current) ? lastTabId.current : ids[0];
    const start = target.scope.find((x) => x.id === startId) ?? (target.viewing?.id === startId ? target.viewing : undefined);
    if (lastTabId.current != null && lastTabId.current !== startId) {
      push({ kind: 'info', text: `${t('대상 탭이 바뀌었습니다', 'Target tab changed')}: ${start?.title || start?.url || alias(startId)}` });
    }
    lastTabId.current = startId;
    setCurrentTab(startId);
    push({ kind: 'user', text, attachments: attachments.map((a) => a.name), url: start?.url, tab: alias(startId) });
    setRunning(true);
    runLock.set(true);
    const ctrl = new AbortController();
    abort.current = ctrl;
    // A local server answers with the model loaded in its own app; use that one, and say so.
    const served = await syncServedModel(saved);
    const provider = served.provider;
    if (served.switched) push({ kind: 'info', text: servedNote(provider.name, served.switched.from, served.switched.to) });
    const scope = new TabScope(ids, startId, aliases.current, {
      signal: ctrl.signal,
      // A tab the AI opened joins the chat's tabs (and shows up in the panel).
      onChange: (next, cur) => {
        target.setScope(next);
        lastTabId.current = cur;
        setCurrentTab(cur);
      },
    });
    const vision = !!provider.vision;
    const ctx: ToolContext = {
      browser: scope.browser(),
      tabs: scope,
      folders,
      vision,
      signal: ctrl.signal,
      memo: memo.current,
      web: webToolOptions(settings),
      sites: sitePolicy(settings),
      linkCheck: settings.linkCheck,
      confirm:
        settings.confirmRisky === false
          ? undefined
          : (what, kind) =>
              new Promise<boolean>((resolve) => {
                const done = (ok: boolean) => {
                  setPending(null);
                  ctrl.signal.removeEventListener('abort', onAbort);
                  resolve(ok);
                };
                const onAbort = () => done(false);
                ctrl.signal.addEventListener('abort', onAbort);
                setPending({ what, kind, answer: done });
              }),
    };

    // The user's own images are reference material and must survive screenshot pruning.
    const keepImages = attachments.some((a) => !!a.image) || undefined;
    const turn = async (request: string): Promise<ChatMessage> => {
      // A step of a long request starts wherever the previous step left off (tab and page).
      const browser = ctx.browser;
      const tabUrl = (await chrome.tabs.get(browser.tabId).catch(() => null))?.url ?? start?.url;
      const { content, images } = await buildUserTurn({ browser, tabs: scope, tabUrl, attachPage: settings.autoAttachPage, vision, attachments, text: request, memo: memo.current });
      return { role: 'user', content, images: images.length ? images : undefined, keepImages };
    };

    const toolItems = new Map<string, number>();
    let planId = 0;
    let planSteps: { text: string; status: StepStatus; note?: string }[] = [];
    let warnedFull = false;
    let lastLlmMs = 0;
    let llmTotal = 0;
    let toolTotal = 0;
    let llmCalls = 0;
    const t0 = Date.now();
    const onEvent = (e: AgentEvent) => {
      switch (e.type) {
        case 'thinking':
          setThinking(true);
          break;
        case 'assistant':
          setThinking(false);
          lastLlmMs = e.ms;
          llmTotal += e.ms;
          llmCalls += 1;
          // A step's closing reply is its note, shown in the plan.
          if (e.step != null && !e.toolCalls.length) break;
          if (e.content || (!e.toolCalls.length && e.reasoning)) push({ kind: 'assistant', text: e.content || t('(빈 응답)', '(empty reply)'), reasoning: e.reasoning });
          break;
        case 'plan':
          setThinking(false);
          llmTotal += e.ms;
          llmCalls += 1;
          if (e.steps.length) {
            planSteps = e.steps.map((s) => ({ text: s, status: 'pending' }));
            planId = push({ kind: 'plan', steps: planSteps });
          }
          break;
        case 'step':
          planSteps = planSteps.map((s, i) => (i === e.index ? { ...s, status: e.status, note: e.note } : s));
          patch(planId, { steps: planSteps });
          if (e.status === 'running') push({ kind: 'info', text: `▶ ${e.index + 1}/${planSteps.length} ${planSteps[e.index].text}` });
          break;
        case 'context-full':
          if (warnedFull) break;
          warnedFull = true;
          push({
            kind: 'info',
            text: t(
              `⚠ 컨텍스트가 거의 가득 찼습니다 (${e.used}/${e.limit} 토큰). 앞부분이 잘려 AI가 지시를 잊을 수 있어요. 설정에서 컨텍스트 길이(num_ctx)를 늘리거나 "새 대화"를 시작하세요.`,
              `⚠ The context is almost full (${e.used}/${e.limit} tokens). The beginning gets cut off and the AI may forget instructions. Raise the context length (num_ctx) in Settings or start a new chat.`,
            ),
          });
          break;
        case 'tool-start':
          toolItems.set(e.call.id, push({ kind: 'tool', label: describeCall(e.call.name, e.call.arguments), status: 'running', llmMs: lastLlmMs }));
          lastLlmMs = 0;
          break;
        case 'tool-end': {
          const id = toolItems.get(e.call.id);
          toolTotal += e.output.ms ?? 0;
          if (e.output.secretValue) secrets.current.add(e.output.secretValue);
          if (id) patch(id, { status: e.output.error ? 'error' : 'ok', detail: e.output.text, ms: e.output.ms, step: e.output.error ? undefined : e.output.step, sources: e.output.sources, ...(e.output.label ? { label: e.output.label } : {}) });
          if (e.output.table) push({ kind: 'table', ...e.output.table });
          break;
        }
        case 'done':
          setThinking(false);
          if (llmCalls > 1 || toolTotal > 0) {
            const total = Date.now() - t0;
            push({
              kind: 'info',
              text: t(
                `⏱ ${(total / 1000).toFixed(1)}s · 모델 ${llmCalls}회 ${(llmTotal / 1000).toFixed(1)}s · 브라우저 동작 ${(toolTotal / 1000).toFixed(1)}s`,
                `⏱ ${(total / 1000).toFixed(1)}s · model ${llmCalls}× ${(llmTotal / 1000).toFixed(1)}s · browser actions ${(toolTotal / 1000).toFixed(1)}s`,
              ),
            });
          }
          if (e.reason === 'error') push({ kind: 'error', text: e.error ?? t('알 수 없는 오류', 'Unknown error') });
          if (e.reason === 'max-steps') push({ kind: 'info', text: t(`최대 단계(${settings.maxSteps})에 도달해 멈췄습니다. 계속하려면 "계속"이라고 보내세요.`, `Stopped after the maximum of ${settings.maxSteps} steps. Send "continue" to go on.`) });
          if (e.reason === 'aborted') push({ kind: 'info', text: t('중단했습니다.', 'Stopped.') });
          if (e.reason === 'declined') push({ kind: 'info', text: t('거부하셔서 그 동작을 하지 않고 멈췄습니다.', 'You declined, so that action was not done and the run stopped.') });
          break;
      }
    };
    // Exposed for debugging from DevTools / tests: the raw conversation sent to the model.
    (window as unknown as { __bpHistory: ChatMessage[] }).__bpHistory = history.current;
    try {
      await scope.begin();
      await runTask({
        text,
        turn,
        split: settings.splitTasks !== false,
        page: { url: start?.url, title: start?.title },
        client: createClient(provider),
        contextLimit: provider.numCtx || (provider.kind === 'ollama' ? 16384 : undefined),
        ctx,
        history: history.current,
        maxSteps: settings.maxSteps,
        signal: ctrl.signal,
        onEvent,
      });
    } finally {
      scope.end();
      lastTabId.current = scope.current;
      setCurrentTab(scope.current);
      runLock.set(false);
      setRunning(false);
      setThinking(false);
      abort.current = null;
    }
  };

  return { items, running, thinking, locked, send, stop, reset, pending, alias, currentTab, secrets: secrets.current };
}

export type ChatState = ReturnType<typeof useChat>;

async function toAttachment(file: File): Promise<Attachment> {
  if (isImageFile(file.name) || file.type.startsWith('image/')) return { name: file.name || 'image.png', size: file.size, image: await fileToDataUrl(file) };
  if (await isProbablyText(file)) {
    const r = await readTextFile(file, 0, 40000);
    return { name: file.name, size: file.size, text: r.more ? r.text + `\n…(truncated, ${formatSize(file.size)} in total)` : r.text };
  }
  throw new Error(`${file.name}: ${t('텍스트/이미지 파일만 첨부할 수 있습니다.', 'only text and image files can be attached.')}`);
}

export function Chat({
  chat,
  settings,
  saveSettings,
  target,
  openSettings,
}: {
  chat: ChatState;
  settings: Settings;
  saveSettings: (s: Settings) => Promise<void>;
  target: TargetTab;
  openSettings: () => void;
}) {
  const tabs = useTabList();
  const [input, setInput] = useState('');
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [attachError, setAttachError] = useState('');
  const listRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const provider = activeProvider(settings);
  const quickPrompts = effectiveQuickPrompts(settings);
  // The site limit turns web search off (it would read other sites); the button shows that.
  const siteLimited = !!sitePolicy(settings);
  const webOn = webEnabled(settings) && !siteLimited;

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [chat.items, chat.thinking]);

  // Text handed over by the context menu ("Palinurus에 … 묻기") lands in the composer.
  useEffect(() => {
    const take = async () => {
      const { pendingPrompt } = await chrome.storage.session.get('pendingPrompt').catch(() => ({ pendingPrompt: '' }));
      if (typeof pendingPrompt === 'string' && pendingPrompt) {
        setInput((cur) => (cur.trim() ? `${cur}\n${pendingPrompt}` : pendingPrompt));
        await chrome.storage.session.remove('pendingPrompt').catch(() => {});
      }
    };
    take();
    const onChange = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'session' && changes.pendingPrompt?.newValue) take();
    };
    chrome.storage.onChanged.addListener(onChange);
    return () => chrome.storage.onChanged.removeListener(onChange);
  }, []);

  const addFiles = async (files: FileList | File[]) => {
    setAttachError('');
    for (const f of Array.from(files)) {
      try {
        const a = await toAttachment(f);
        setAttachments((xs) => [...xs, a]);
      } catch (e) {
        setAttachError((e as Error).message);
      }
    }
  };

  const submit = () => {
    const text = input.trim();
    if (!text || chat.running) return;
    chat.send(text, attachments);
    setInput('');
    setAttachments([]);
  };

  // The tab the next request starts in: where the AI last worked, else the first picked, else the viewed one.
  const scope = target.scope;
  const tab = scope.find((x) => x.id === chat.currentTab) ?? scope[0] ?? (target.scopeIds.length ? null : target.viewing);
  const controllable = isControllableUrl(tab?.url);
  const tabLabel = (t: chrome.tabs.Tab) => {
    const name = t.title || t.url || i18n('새 탭', 'New tab');
    return name.length > 48 ? `${name.slice(0, 47)}…` : name;
  };
  const addable = tabs.filter((x) => x.id != null && !target.scopeIds.includes(x.id));
  const pick = (value: string) => {
    if (!value) return;
    if (value === 'follow') return target.setScope([], 'user');
    // Picking a tab is the user's choice from then on, also for a tab the chat took by itself.
    target.setScope([...target.scopeIds, Number(value)], 'user');
  };

  return (
    <div
      className={`chat ${dragOver ? 'drag' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
      }}
    >
      <div className="chat-head">
        <select
          data-testid="model-select"
          value={provider?.id ?? ''}
          onChange={(e) => saveSettings({ ...settings, activeProviderId: e.target.value })}
          disabled={!settings.providers.length}
        >
          {!settings.providers.length && <option value="">{t('모델 없음', 'No model')}</option>}
          {settings.providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} · {p.model || t('모델 미선택', 'no model picked')}
            </option>
          ))}
        </select>
        <button
          className="ghost"
          title={t('대화를 Markdown 파일로 저장', 'Save the chat as a Markdown file')}
          data-testid="export-chat"
          disabled={!chat.items.length}
          onClick={() => downloadText(`palinurus-chat-${Date.now()}.md`, chatToMarkdown(chat.items, provider ? `${provider.name} · ${provider.model}` : undefined, chat.secrets), 'text/markdown')}
        >
          {t('내보내기', 'Export')}
        </button>
        <button
          className="ghost"
          title={t('이 대화에서 수행한 동작을 Playwright 테스트 코드로 저장 (모델 없이 재실행)', 'Save the actions of this chat as a Playwright test (replay without a model)')}
          data-testid="export-playwright"
          disabled={!chat.items.some((it) => it.kind === 'tool' && it.step)}
          onClick={() => downloadText(`palinurus-chat-${Date.now()}.spec.ts`, chatToPlaywright(chat.items, provider ? `${provider.name} · ${provider.model}` : undefined, chat.secrets), 'text/plain')}
        >
          Playwright
        </button>
        <button className="ghost" onClick={chat.reset} title={t('새 대화', 'New chat')} data-testid="new-chat" disabled={chat.running}>
          {t('새 대화', 'New chat')}
        </button>
      </div>
      <div className={`target ${controllable ? '' : 'warn'}`}>
        <span className={`target-label${scope.length ? ' scoped' : ''}`} data-testid="target">
          {scope.length ? (
            <>
              <span className="target-prefix">
                <span className="dot" /> 📌 {controllable ? t('AI가 보는 탭', 'AI tabs') : t('제어 불가 탭', 'Uncontrollable tab')}:{' '}
              </span>
              {scope.map((x) => (
                <span key={x.id} className={`scope-tab ${x.id === tab?.id ? 'current' : ''}`} data-testid="scope-tab" title={x.url}>
                  {scope.length > 1 && <b>{chat.alias(x.id!)}</b>} <span className="scope-name">{tabLabel(x)}</span>
                  {!chat.running && (
                    <button
                      className="scope-remove"
                      data-testid="scope-remove"
                      title={t('이 탭 빼기', 'Remove this tab')}
                      onClick={() => target.setScope(target.scopeIds.filter((id) => id !== x.id), 'user')}
                    >
                      ✕
                    </button>
                  )}
                </span>
              ))}
            </>
          ) : tab ? (
            <>
              <span className="dot" /> {controllable ? t('대상 탭', 'Target tab') : t('제어 불가 탭', 'Uncontrollable tab')}: {tab.title || tab.url}
            </>
          ) : (
            t('대상 탭 없음', 'No target tab')
          )}
        </span>
        <select data-testid="target-select" title={t('AI가 보고 조작할 탭', 'The tabs the AI sees and operates')} value="" disabled={chat.running} onChange={(e) => pick(e.target.value)}>
          <option value="">{scope.length ? t('+ 탭 추가', '+ Add tab') : t('탭 고르기', 'Pick tabs')}</option>
          {scope.length > 0 && <option value="follow">{t('고정 해제 (보고 있는 탭 쓰기)', 'Unpin (use the tab I am viewing)')}</option>}
          <optgroup label={t('이 탭도 보기 (고정)', 'Also use this tab (pin)')}>
            {addable.map((x) => (
              <option key={x.id} value={x.id}>
                📌 {tabLabel(x)}
                {x.id === target.viewing?.id ? ` ${t('(보는 중)', '(viewing)')}` : ''}
              </option>
            ))}
          </optgroup>
        </select>
      </div>
      {target.lockLost && (
        <div className="target-note warn" data-testid="target-note">
          {t('AI가 쓰던 탭이 닫혀서, 다음 요청은 지금 보고 있는 탭에서 합니다.', 'The tab the AI used was closed, so the next request uses the tab you are viewing.')}
        </div>
      )}
      {scope.length > 0 && !target.lockLost && (
        <div className="target-note" data-testid="target-note">
          {target.scopeBy === 'chat'
            ? t('이 대화는 이 탭에서 이어집니다. 다른 탭으로 가도 AI는 따라가지 않아요. 새 대화를 누르면 풀립니다.', 'This chat stays in this tab: the AI does not follow you to other tabs. New chat lets it go.')
            : scope.length === 1
              ? t('AI는 이 탭만 보고 조작합니다. 다른 탭이나 프로그램을 사용해도 됩니다.', 'The AI works only on this tab. You can use other tabs and apps meanwhile.')
              : t(`AI는 이 ${scope.length}개 탭만 보고 조작합니다. 다른 탭이나 프로그램을 사용해도 됩니다.`, `The AI works only on these ${scope.length} tabs. You can use other tabs and apps meanwhile.`)}
        </div>
      )}

      {chat.pending && (
        <div className="confirm-bar" data-testid="confirm-bar" role="alertdialog">
          <span>
            {chat.pending.kind === 'upload'
              ? t('AI가 내 파일을 이 사이트에 올리려고 합니다', 'The AI is about to upload your file to this site')
              : t('AI가 누르려고 합니다', 'The AI is about to click')}
            : <b>{chat.pending.what}</b>
          </span>
          <span className="confirm-actions">
            <button data-testid="confirm-allow" onClick={() => chat.pending?.answer(true)}>
              {t('허용', 'Allow')}
            </button>
            <button className="ghost" data-testid="confirm-deny" onClick={() => chat.pending?.answer(false)}>
              {t('거부', 'Deny')}
            </button>
          </span>
        </div>
      )}
      <div className="messages" ref={listRef} data-testid="messages">
        {!chat.items.length && (
          <div className="empty">
            {!settings.providers.length ? (
              <>
                <p>{t('먼저 LLM을 연결하세요.', 'Connect an LLM first.')}</p>
                <button onClick={openSettings}>{t('모델 연결하기', 'Connect a model')}</button>
              </>
            ) : (
              <>
                <p>{t('현재 탭에서 할 일을 말해 보세요.', 'Tell me what to do on the current tab.')}</p>
                <ul>
                  <li>{t('"이 페이지 요약해줘"', '"Summarize this page"')}</li>
                  <li>{t('"검색창에 맥북 입력하고 검색해줘"', '"Type MacBook in the search box and search"')}</li>
                  <li>{t('"이 폼을 내 파일 내용으로 채워줘"', '"Fill this form from my file"')}</li>
                </ul>
              </>
            )}
          </div>
        )}
        {chat.items.map((it) => (
          <Item key={it.id} item={it} />
        ))}
        {chat.thinking && (
          <div className="msg thinking" data-testid="thinking">
            <span className="spinner" /> {t('생각 중…', 'Thinking…')}
          </div>
        )}
      </div>

      {attachments.length > 0 && (
        <div className="attachments">
          {attachments.map((a, i) => (
            <span key={i} className="chip">
              {a.image ? '🖼' : '📄'} {a.name} <small>{formatSize(a.size)}</small>
              <button onClick={() => setAttachments((xs) => xs.filter((_, j) => j !== i))} aria-label={t('제거', 'Remove')}>
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      {attachError && <div className="attach-error">{attachError}</div>}

      {quickPrompts.length > 0 && !chat.running && (
        <div className="quick" data-testid="chat-quick-prompts">
          {quickPrompts.map((p) => (
            <button
              key={p}
              className="chip-btn"
              title={p}
              data-testid="quick-prompt"
              onClick={() => {
                setInput(p);
                (document.querySelector('[data-testid=chat-input]') as HTMLTextAreaElement | null)?.focus();
              }}
            >
              {p.length > 26 ? p.slice(0, 25) + '…' : p}
            </button>
          ))}
        </div>
      )}
      <div className="composer">
        <textarea
          data-testid="chat-input"
          value={input}
          placeholder={t('무엇을 할까요? (Enter 전송, Shift+Enter 줄바꿈, 파일은 끌어다 놓기)', 'What should I do? (Enter to send, Shift+Enter for a new line, drop files to attach)')}
          onChange={(e) => setInput(e.target.value)}
          onPaste={(e) => {
            const files = Array.from(e.clipboardData.files);
            if (files.length) {
              e.preventDefault();
              addFiles(files);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
          rows={3}
        />
        <div className="composer-actions">
          <input ref={fileRef} type="file" multiple hidden data-testid="attach-input" onChange={(e) => e.target.files && addFiles(e.target.files)} />
          <button className="ghost" onClick={() => fileRef.current?.click()} title={t('파일 첨부', 'Attach a file')}>
            📎
          </button>
          <button
            className={`ghost web-toggle ${webOn ? 'on' : ''}`}
            data-testid="web-toggle"
            aria-pressed={webOn}
            disabled={chat.running || siteLimited}
            onClick={() => saveSettings({ ...settings, web: { ...settings.web, enabled: !webOn } })}
            title={
              siteLimited
                ? t('사이트 제한이 켜져 있어 웹 검색은 쓰지 않습니다 (설정 → 사이트 제한).', 'Web search is off while the site limit is on (Settings → Site limit).')
                : webOn
                ? t('웹 검색 켜짐: AI가 필요하면 인터넷을 검색하고 페이지를 읽습니다. 누르면 끕니다.', 'Web search on: the AI may search the internet and read pages when it needs to. Click to turn off.')
                : t('웹 검색 꺼짐: AI는 현재 탭과 파일만 봅니다. 누르면 켭니다.', 'Web search off: the AI only sees the current tab and your files. Click to turn on.')
            }
          >
            🌐
          </button>
          {chat.running ? (
            <button className="danger" data-testid="stop" onClick={chat.stop}>
              {t('중지', 'Stop')}
            </button>
          ) : (
            <button data-testid="send" onClick={submit} disabled={!input.trim() || chat.locked} title={chat.locked ? t('자동화 탭에서 실행 중', 'Running in the Automation tab') : ''}>
              {t('보내기', 'Send')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function Item({ item }: { item: UIItem }) {
  const [open, setOpen] = useState(false);
  switch (item.kind) {
    case 'user':
      return (
        <div className="msg user" data-testid="msg-user">
          {item.text}
          {item.attachments.length > 0 && <div className="msg-attach">📎 {item.attachments.join(', ')}</div>}
        </div>
      );
    case 'assistant':
      return (
        <div className="msg assistant" data-testid="msg-assistant">
          {item.reasoning && (
            <details className="reasoning">
              <summary>{t('생각 과정', 'Reasoning')}</summary>
              <pre>{item.reasoning}</pre>
            </details>
          )}
          <div className="text md">
            <Markdown text={item.text} />
          </div>
        </div>
      );
    case 'tool':
      return (
        <div className={`msg tool ${item.status}`} data-testid="msg-tool" data-status={item.status}>
          <button className="tool-line" onClick={() => setOpen(!open)}>
            <span className="tool-icon">{item.status === 'running' ? <span className="spinner" /> : item.status === 'ok' ? '✓' : '✕'}</span>
            {item.label}
            {item.ms != null && (
              <small className="muted tool-time" title={item.llmMs ? t(`모델 판단 ${(item.llmMs / 1000).toFixed(1)}s + 동작 ${(item.ms / 1000).toFixed(1)}s`, `model ${(item.llmMs / 1000).toFixed(1)}s + action ${(item.ms / 1000).toFixed(1)}s`) : undefined}>
                {item.llmMs ? `${(item.llmMs / 1000).toFixed(1)}s + ` : ''}
                {(item.ms / 1000).toFixed(1)}s
              </small>
            )}
          </button>
          {item.sources && item.sources.length > 0 && <Sources list={item.sources} />}
          {open && item.detail && <pre className="tool-detail">{item.detail}</pre>}
        </div>
      );
    case 'error':
      return (
        <div className="msg error" data-testid="msg-error">
          {item.text}
        </div>
      );
    case 'info':
      return <div className="msg info">{item.text}</div>;
    case 'plan':
      return (
        <div className="msg plan" data-testid="plan">
          <div className="plan-title">📋 {t(`긴 요청이라 ${item.steps.length}단계로 나눠서 진행합니다`, `A long request: doing it in ${item.steps.length} steps`)}</div>
          <ol>
            {item.steps.map((s, i) => (
              <li key={i} className={s.status} data-testid="plan-step" data-status={s.status}>
                <span className="plan-icon">{s.status === 'running' ? <span className="spinner" /> : s.status === 'done' ? '✓' : s.status === 'failed' ? '✕' : '○'}</span>
                <span>
                  {s.text}
                  {s.note && <small className="plan-note">{s.note}</small>}
                </span>
              </li>
            ))}
          </ol>
        </div>
      );
    case 'table':
      return <TableItem item={item} />;
  }
}

function hostOf(url: string) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

/** Pages a web_search found or read, as links the user can open. */
function Sources({ list }: { list: Source[] }) {
  return (
    <ol className="sources" data-testid="sources">
      {list.map((s, i) => (
        <li key={i}>
          <a href={s.url} target="_blank" rel="noreferrer" title={s.url}>
            {s.title}
          </a>{' '}
          <small className="muted">
            {hostOf(s.url)}
            {s.date ? ` · ${s.date}` : ''}
          </small>
        </li>
      ))}
    </ol>
  );
}

/** The model's answer with its Markdown rendered (React elements only, never HTML from the text). */
function Markdown({ text }: { text: string }) {
  const tree = useMemo(() => parseMarkdown(text), [text]);
  return <MdBlocks list={tree} />;
}

function MdBlocks({ list }: { list: Block[] }) {
  return <>{list.map((b, i) => <MdBlock key={i} b={b} />)}</>;
}

function MdBlock({ b }: { b: Block }) {
  switch (b.t) {
    case 'p':
      return <p><MdInline list={b.children} /></p>;
    case 'h': {
      const H = `h${Math.min(b.level + 2, 6)}` as 'h3';
      return <H><MdInline list={b.children} /></H>;
    }
    case 'code':
      return <pre className="md-code" data-lang={b.lang || undefined}><code>{b.text}</code></pre>;
    case 'quote':
      return <blockquote><MdBlocks list={b.children} /></blockquote>;
    case 'hr':
      return <hr />;
    case 'list': {
      const items = b.items.map((it, i) => (
        <li key={i}>
          {/* A one-paragraph item reads as a line, without paragraph spacing. */}
          {it.length === 1 && it[0].t === 'p' ? <MdInline list={it[0].children} /> : <MdBlocks list={it} />}
        </li>
      ));
      return b.ordered ? <ol start={b.start}>{items}</ol> : <ul>{items}</ul>;
    }
    case 'table':
      return (
        <div className="md-table">
          <table>
            <thead>
              <tr>{b.head.map((c, k) => <th key={k} style={b.align[k] ? { textAlign: b.align[k] } : undefined}><MdInline list={c} /></th>)}</tr>
            </thead>
            <tbody>
              {b.rows.map((r, i) => (
                <tr key={i}>{r.map((c, k) => <td key={k} style={b.align[k] ? { textAlign: b.align[k] } : undefined}><MdInline list={c} /></td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      );
  }
}

function MdInline({ list }: { list: Inline[] }) {
  return (
    <>
      {list.map((n, i) => {
        switch (n.t) {
          case 'text':
            return <Fragment key={i}>{n.text}</Fragment>;
          case 'code':
            return <code key={i}>{n.text}</code>;
          case 'link':
            return <a key={i} href={n.url} target="_blank" rel="noreferrer">{n.text}</a>;
          case 'strong':
            return <strong key={i}><MdInline list={n.children} /></strong>;
          case 'em':
            return <em key={i}><MdInline list={n.children} /></em>;
          case 'del':
            return <del key={i}><MdInline list={n.children} /></del>;
        }
      })}
    </>
  );
}

const TABLE_PREVIEW_ROWS = 100;

function TableItem({ item }: { item: Extract<UIItem, { kind: 'table' }> }) {
  const [copied, setCopied] = useState('');
  const copy = async (label: string, text: string) => {
    await navigator.clipboard.writeText(text);
    setCopied(label);
    setTimeout(() => setCopied(''), 1500);
  };
  const shown = item.rows.slice(0, TABLE_PREVIEW_ROWS);
  return (
    <div className="msg table" data-testid="msg-table">
      <div className="table-head">
        <b>{item.title || t('표', 'Table')}</b> <small className="muted">{t(`${item.rows.length}행`, `${item.rows.length} rows`)}</small>
        <span className="spacer" />
        <button className="ghost" onClick={() => copy('csv', toCSV(item))}>
          {copied === 'csv' ? t('복사됨', 'Copied') : t('CSV 복사', 'Copy CSV')}
        </button>
        <button className="ghost" data-testid="table-csv" onClick={() => downloadText(`${(item.title || 'table').replace(/[^\p{L}\p{N}_-]+/gu, '_')}.csv`, '\ufeff' + toCSV(item), 'text/csv')}>
          {t('CSV 저장', 'Save CSV')}
        </button>
        <button className="ghost" onClick={() => copy('md', toMarkdownTable(item))}>
          {copied === 'md' ? t('복사됨', 'Copied') : 'Markdown'}
        </button>
      </div>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              {item.columns.map((c, i) => (
                <th key={i}>{c}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((r, i) => (
              <tr key={i}>
                {r.map((c, j) => (
                  <td key={j}>{c}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {item.rows.length > shown.length && <small className="muted">{t(`(+${item.rows.length - shown.length}행 더 — CSV로 받으세요)`, `(+${item.rows.length - shown.length} more rows — download the CSV)`)}</small>}
    </div>
  );
}
