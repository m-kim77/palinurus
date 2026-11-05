import { useEffect, useRef, useState } from 'react';
import { runAgent, type AgentEvent } from '../../lib/agent/agent';
import { describeCall } from '../../lib/agent/tools';
import { BrowserController, isControllableUrl } from '../../lib/browser/actions';
import { dialogs } from '../../lib/browser/dialogs';
import { fileToDataUrl, formatSize, isImageFile, isProbablyText, readTextFile, type FolderSource } from '../../lib/files/store';
import { createClient, type ChatMessage } from '../../lib/providers';
import { activeProvider, type Settings } from '../../lib/settings';
import { useTabList, type TargetTab } from '../hooks';

type UIItem =
  | { id: number; kind: 'user'; text: string; attachments: string[] }
  | { id: number; kind: 'assistant'; text: string; reasoning?: string }
  | { id: number; kind: 'tool'; label: string; status: 'running' | 'ok' | 'error'; detail?: string }
  | { id: number; kind: 'error'; text: string }
  | { id: number; kind: 'info'; text: string };

interface Attachment {
  name: string;
  size: number;
  text?: string;
  image?: string;
}

let uid = 1;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export function useChat(settings: Settings | null, target: chrome.tabs.Tab | null, folders: FolderSource[]) {
  const [items, setItems] = useState<UIItem[]>([]);
  const [running, setRunning] = useState(false);
  const [thinking, setThinking] = useState(false);
  const history = useRef<ChatMessage[]>([]);
  const abort = useRef<AbortController | null>(null);
  const lastTabId = useRef<number | null>(null);

  const push = (item: DistributiveOmit<UIItem, 'id'>) => {
    const id = uid++;
    setItems((xs) => [...xs, { ...item, id } as UIItem]);
    return id;
  };
  const patch = (id: number, p: Partial<UIItem>) => setItems((xs) => xs.map((x) => (x.id === id ? ({ ...x, ...p } as UIItem) : x)));

  const reset = () => {
    abort.current?.abort();
    history.current = [];
    lastTabId.current = null;
    setItems([]);
  };

  const stop = () => abort.current?.abort();

  const send = async (text: string, attachments: Attachment[]) => {
    if (!settings || running) return;
    const provider = activeProvider(settings);
    if (!provider) {
      push({ kind: 'error', text: '설정 탭에서 먼저 모델을 연결하세요.' });
      return;
    }
    if (!target?.id) {
      push({ kind: 'error', text: '대상 탭을 찾을 수 없습니다.' });
      return;
    }
    if (lastTabId.current != null && lastTabId.current !== target.id) {
      push({ kind: 'info', text: `대상 탭이 바뀌었습니다: ${target.title || target.url}` });
    }
    lastTabId.current = target.id;
    push({ kind: 'user', text, attachments: attachments.map((a) => a.name) });
    setRunning(true);
    const ctrl = new AbortController();
    abort.current = ctrl;
    const browser = new BrowserController(target.id);
    const vision = !!provider.vision;
    // Answer page dialogs automatically while the AI works on this tab.
    dialogs.begin(target.id);

    // Build the user message: current page and attachments first, the request last
    // (small models follow the most recent text best).
    const parts: string[] = [];
    const images: string[] = [];
    if (settings.autoAttachPage) {
      if (isControllableUrl(target.url)) {
        try {
          parts.push(`Current page:\n${await browser.snapshotText()}`);
          if (vision) images.push(await browser.screenshot());
        } catch (e) {
          parts.push(`(Could not read the current page: ${(e as Error).message})`);
        }
      } else {
        parts.push(`(The current tab is ${target.url || 'empty'}, which cannot be controlled. Use navigate to open a website.)`);
      }
    }
    for (const a of attachments) {
      if (a.text != null) parts.push(`<file name="${a.name}">\n${a.text}\n</file>`);
      if (a.image) {
        if (vision) images.push(a.image);
        else parts.push(`(Attached image "${a.name}" omitted: the selected model has no vision enabled.)`);
      }
    }
    const lang = /[\uac00-\ud7a3]/.test(text) ? '\n(Answer in Korean.)' : '';
    parts.push(`User request: ${text}${lang}`);
    const content = parts.join('\n\n');
    history.current.push({ role: 'user', content, images: images.length ? images : undefined });

    const toolItems = new Map<string, number>();
    const onEvent = (e: AgentEvent) => {
      switch (e.type) {
        case 'thinking':
          setThinking(true);
          break;
        case 'assistant':
          setThinking(false);
          if (e.content || (!e.toolCalls.length && e.reasoning)) push({ kind: 'assistant', text: e.content || '(빈 응답)', reasoning: e.reasoning });
          break;
        case 'context-full':
          push({ kind: 'info', text: `⚠ 컨텍스트가 거의 가득 찼습니다 (${e.used}/${e.limit} 토큰). 앞부분이 잘려 AI가 지시를 잊을 수 있어요. 설정에서 컨텍스트 길이(num_ctx)를 늘리거나 "새 대화"를 시작하세요.` });
          break;
        case 'tool-start':
          toolItems.set(e.call.id, push({ kind: 'tool', label: describeCall(e.call.name, e.call.arguments), status: 'running' }));
          break;
        case 'tool-end': {
          const id = toolItems.get(e.call.id);
          if (id) patch(id, { status: e.output.error ? 'error' : 'ok', detail: e.output.text });
          break;
        }
        case 'done':
          setThinking(false);
          if (e.reason === 'error') push({ kind: 'error', text: e.error ?? '알 수 없는 오류' });
          if (e.reason === 'max-steps') push({ kind: 'info', text: `최대 단계(${settings.maxSteps})에 도달해 멈췄습니다. 계속하려면 "계속"이라고 보내세요.` });
          if (e.reason === 'aborted') push({ kind: 'info', text: '중단했습니다.' });
          break;
      }
    };
    // Exposed for debugging from DevTools / tests: the raw conversation sent to the model.
    (window as unknown as { __bpHistory: ChatMessage[] }).__bpHistory = history.current;
    try {
      await runAgent({
        client: createClient(provider),
        contextLimit: provider.kind === 'ollama' ? provider.numCtx || 16384 : undefined,
        ctx: { browser, folders, vision },
        history: history.current,
        maxSteps: settings.maxSteps,
        signal: ctrl.signal,
        onEvent,
      });
    } finally {
      dialogs.end(target.id);
      setRunning(false);
      setThinking(false);
      abort.current = null;
    }
  };

  return { items, running, thinking, send, stop, reset };
}

export type ChatState = ReturnType<typeof useChat>;

async function toAttachment(file: File): Promise<Attachment> {
  if (isImageFile(file.name) || file.type.startsWith('image/')) return { name: file.name || 'image.png', size: file.size, image: await fileToDataUrl(file) };
  if (await isProbablyText(file)) {
    const r = await readTextFile(file, 0, 40000);
    return { name: file.name, size: file.size, text: r.more ? r.text + `\n…(truncated, ${r.total} chars total)` : r.text };
  }
  throw new Error(`${file.name}: 텍스트/이미지 파일만 첨부할 수 있습니다.`);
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
  const tab = target.tab;
  const [input, setInput] = useState('');
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [attachError, setAttachError] = useState('');
  const listRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const provider = activeProvider(settings);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [chat.items, chat.thinking]);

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

  const controllable = isControllableUrl(tab?.url);
  const locked = target.lockedId != null;
  const tabLabel = (t: chrome.tabs.Tab) => {
    const name = t.title || t.url || '새 탭';
    return name.length > 48 ? `${name.slice(0, 47)}…` : name;
  };
  // The picked tab is always selectable, even before the list has loaded.
  const tabOptions = locked && tab && !tabs.some((t) => t.id === tab.id) ? [tab, ...tabs] : tabs;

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
          {!settings.providers.length && <option value="">모델 없음</option>}
          {settings.providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} · {p.model || '모델 미선택'}
            </option>
          ))}
        </select>
        <button className="ghost" onClick={chat.reset} title="새 대화" disabled={chat.running}>
          새 대화
        </button>
      </div>
      <div className={`target ${controllable ? '' : 'warn'}`}>
        <span className="target-label" data-testid="target">
          {tab ? (
            <>
              <span className="dot" /> {locked ? '📌 ' : ''}
              {controllable ? '대상 탭' : '제어 불가 탭'}: {tab.title || tab.url}
            </>
          ) : (
            '대상 탭 없음'
          )}
        </span>
        <select
          data-testid="target-select"
          title="AI가 보고 조작할 탭"
          value={target.lockedId ?? 'follow'}
          disabled={chat.running}
          onChange={(e) => target.setLocked(e.target.value === 'follow' ? null : Number(e.target.value))}
        >
          <option value="follow">보고 있는 탭 따라가기</option>
          <optgroup label="이 탭만 보기 (고정)">
            {tabOptions.map((t) => (
              <option key={t.id} value={t.id}>
                📌 {tabLabel(t)}
              </option>
            ))}
          </optgroup>
        </select>
      </div>
      {target.lockLost && (
        <div className="target-note warn" data-testid="target-note">
          고정했던 탭이 닫혀서, 지금 보고 있는 탭을 따라가도록 바뀌었습니다.
        </div>
      )}
      {locked && !target.lockLost && (
        <div className="target-note" data-testid="target-note">
          AI는 이 탭만 보고 조작합니다. 다른 탭이나 프로그램을 사용해도 됩니다.
        </div>
      )}

      <div className="messages" ref={listRef} data-testid="messages">
        {!chat.items.length && (
          <div className="empty">
            {!settings.providers.length ? (
              <>
                <p>먼저 LLM을 연결하세요.</p>
                <button onClick={openSettings}>모델 연결하기</button>
              </>
            ) : (
              <>
                <p>현재 탭에서 할 일을 말해 보세요.</p>
                <ul>
                  <li>"이 페이지 요약해줘"</li>
                  <li>"검색창에 맥북 입력하고 검색해줘"</li>
                  <li>"이 폼을 내 파일 내용으로 채워줘"</li>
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
            <span className="spinner" /> 생각 중…
          </div>
        )}
      </div>

      {attachments.length > 0 && (
        <div className="attachments">
          {attachments.map((a, i) => (
            <span key={i} className="chip">
              {a.image ? '🖼' : '📄'} {a.name} <small>{formatSize(a.size)}</small>
              <button onClick={() => setAttachments((xs) => xs.filter((_, j) => j !== i))} aria-label="제거">
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      {attachError && <div className="attach-error">{attachError}</div>}

      <div className="composer">
        <textarea
          data-testid="chat-input"
          value={input}
          placeholder="무엇을 할까요? (Enter 전송, Shift+Enter 줄바꿈, 파일은 끌어다 놓기)"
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
          <button className="ghost" onClick={() => fileRef.current?.click()} title="파일 첨부">
            📎
          </button>
          {chat.running ? (
            <button className="danger" data-testid="stop" onClick={chat.stop}>
              중지
            </button>
          ) : (
            <button data-testid="send" onClick={submit} disabled={!input.trim()}>
              보내기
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
              <summary>생각 과정</summary>
              <pre>{item.reasoning}</pre>
            </details>
          )}
          <div className="text">{item.text}</div>
        </div>
      );
    case 'tool':
      return (
        <div className={`msg tool ${item.status}`} data-testid="msg-tool" data-status={item.status}>
          <button className="tool-line" onClick={() => setOpen(!open)}>
            <span className="tool-icon">{item.status === 'running' ? <span className="spinner" /> : item.status === 'ok' ? '✓' : '✕'}</span>
            {item.label}
          </button>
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
  }
}
