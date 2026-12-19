import { CaptchaCard } from './CaptchaCard';
import { Fragment, useEffect, useRef, useState } from 'react';
import type { Attachment } from '../../lib/agent/prompt';
import { isControllableUrl } from '../../lib/browser/actions';
import { fileToDataUrl, formatSize, isImageFile, isProbablyText, foldersToAllow, readTextFile, type FolderSource } from '../../lib/files/store';
import { getLang, t, t as i18n } from '../../lib/i18n';
import { sendTranslate, translateStatus } from '../../lib/translate/control';
import { STATUS, type StatusMessage, type TranslateStatus } from '../../lib/translate/protocol';
import { activeProvider, effectiveQuickPrompts, sitePolicy, webEnabled, type Settings } from '../../lib/settings';
import { useTabList, type TargetTab } from '../hooks';
import { chatToMarkdown, chatToPlaywright, downloadText } from './chatItems';
import { Item } from './ChatItem';
import { ChatStuckReport } from './ChatStuckReport';
import { ConfirmButtons } from './ConfirmButtons';
import { IdentityConfirm } from './IdentityConfirm';
import { VaultUnlockCard } from './VaultUnlock';
import { IdentityChip } from './IdentityChip';
import { Files } from './Files';
import type { ChatState } from './useChat';
import { answerModelOf } from './chatModel';
import { ChatUsageLine } from '../sessions/ChatUsageLine';
import { photoRefusal } from '../sessions/photos';
import { PhotoLightbox, SessionPhotoRow, type PreviewPhoto } from '../sessions/SessionPhotoRow';
import { Icon, ThinkingSelect } from '../sessions/ChatComposerParts';

export { chatToMarkdown, chatToPlaywright } from './chatItems';
export { useChat, type ChatState } from './useChat';

async function toAttachment(file: File): Promise<Attachment> {
  if (isImageFile(file.name) || file.type.startsWith('image/')) return { name: file.name || 'image.png', size: file.size, image: await fileToDataUrl(file) };
  if (await isProbablyText(file)) {
    const r = await readTextFile(file, 0, 40000);
    return { name: file.name, size: file.size, text: r.more ? r.text + `\n…(truncated, ${formatSize(file.size)} in total)` : r.text };
  }
  throw new Error(`${file.name}: ${t('텍스트/이미지 파일만 첨부할 수 있습니다.', 'only text and image files can be attached.')}`);
}

export function ChatApproval({ chat }: { chat: ChatState }) {
  if (!chat.pending) return null;
  return (
    <div className="confirm-bar" data-testid="confirm-bar" role="alertdialog">
      <span className="confirm-text">
        {chat.pending.kind === 'upload'
          ? t('AI가 내 파일을 이 사이트에 올리려고 합니다', 'The AI is about to upload your file to this site')
          : chat.pending.kind === 'eval'
            ? t('AI가 페이지에서 JavaScript를 실행하려고 합니다', 'The AI wants to run JavaScript on this page')
            : chat.pending.kind === 'request'
              ? t('AI가 기록된 요청을 바꿔 다시 보내려고 합니다', 'The AI wants to send a recorded request again')
              : t('AI가 누르려고 합니다', 'The AI is about to click')}
        : {chat.pending.kind === 'eval' ? <pre className="eval-code">{chat.pending.what}</pre> : <b>{chat.pending.what}</b>}
      </span>
      <ConfirmButtons kind={chat.pending.kind} offerRule={chat.pending.offerRule} answer={(c) => chat.pending?.answer(c)} testPrefix="confirm" />
    </div>
  );
}

export function Chat({
  active = true,
  chat,
  settings,
  saveSettings,
  target,
  folders = [],
  reloadFolders,
  openSettings,
  shown = true,
  draft,
  ownerOf,
  onOpenRecent,
}: {
  active?: boolean;
  chat: ChatState;
  settings: Settings;
  saveSettings: (s: Settings) => Promise<void>;
  target: TargetTab;
  folders?: FolderSource[];
  reloadFolders?: () => Promise<void>;
  openSettings: (section?: string) => void;
  /** This conversation tab is the one on screen (several stay mounted; only the shown one takes the context menu's text). */
  shown?: boolean;
  /** The composer's text kept outside (the session screen keeps a draft per view); local state otherwise. */
  draft?: { value: string; set: (text: string) => void };
  /** The name of the other lane (session) that has this tab, if one has it: the chat cannot add it. */
  ownerOf?: (tabId: number) => string | undefined;
  /** The session screen opens a recent conversation: one already open in a tab goes to that tab (session-screen §7). Absent: the chat opens it here. */
  onOpenRecent?: (id: string) => void;
}) {
  const tabs = useTabList(shown);
  const [localInput, setLocalInput] = useState('');
  const input = draft ? draft.value : localInput;
  const inputRef = useRef(input);
  inputRef.current = input;
  const setInput = (next: string | ((cur: string) => string)) => {
    const value = typeof next === 'function' ? next(inputRef.current) : next;
    inputRef.current = value;
    if (draft) draft.set(value);
    else setLocalInput(value);
  };
  const [pickNote, setPickNote] = useState('');
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [attachError, setAttachError] = useState('');
  const [historyOpen, setHistoryOpen] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const [translateOpen, setTranslateOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [trStatus, setTrStatus] = useState<TranslateStatus | undefined>();
  const [trBusy, setTrBusy] = useState(false);
  const [trError, setTrError] = useState('');
  const [editingItemId, setEditingItemId] = useState<number | null>(null);
  const [pauseNote, setPauseNote] = useState('');
  // The session screen's direct chat (session-screen §4): photo previews, the wait notice and instructions during a run.
  const sessionScreen = !!settings.sessionScreen;
  const [bigPhoto, setBigPhoto] = useState<Pick<PreviewPhoto, 'name' | 'url'> | null>(null);
  const [busyNote, setBusyNote] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [guideText, setGuideText] = useState('');
  const [guideError, setGuideError] = useState('');
  const listRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const inputEl = useRef<HTMLTextAreaElement>(null);
  const provider = activeProvider(settings);
  const quickPrompts = effectiveQuickPrompts(settings);
  // The site limit turns web search off (it would read other sites); the button shows that.
  const siteLimited = !!sitePolicy(settings);
  const webOn = webEnabled(settings) && !siteLimited;

  useEffect(() => {
    if (!active) {
      setFilesOpen(false);
      setTranslateOpen(false);
      setMoreOpen(false);
    }
  }, [active]);

  useEffect(() => {
    if (!chat.paused) setPauseNote('');
  }, [chat.paused]);

  // A run that ends closes what belongs to it: the wait notice and the instruction sheet.
  useEffect(() => {
    if (chat.running) return;
    setBusyNote(false);
    setGuideOpen(false);
    setGuideError('');
  }, [chat.running]);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [chat.items, chat.thinking]);

  // Text handed over by the context menu ("Palinurus에 … 묻기") lands in the composer of the conversation tab on screen.
  useEffect(() => {
    if (!shown) return;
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
  }, [shown]);

  const addFiles = async (files: FileList | File[]) => {
    setAttachError('');
    let photos = attachments.filter((a) => a.image).length;
    for (const f of Array.from(files)) {
      try {
        // A picture: 4 at a time, png, jpeg, webp or gif, 10 MB each (session-screen §4.3).
        if (sessionScreen && (isImageFile(f.name) || f.type.startsWith('image/'))) {
          const refusal = photoRefusal({ type: f.type, size: f.size }, photos);
          if (refusal) {
            setAttachError(refusal);
            continue;
          }
          photos += 1;
        }
        const a = await toAttachment(f);
        setAttachments((xs) => [...xs, a]);
      } catch (e) {
        setAttachError((e as Error).message);
      }
    }
  };

  const submit = () => {
    const text = input.trim();
    if (!text) return;
    // While it works the text stays a draft; an instruction for the running work goes through "작업 지시" (§4.1).
    if (sessionScreen && chat.running) {
      setBusyNote(true);
      return;
    }
    if (chat.running || !chat.ready) return;
    void chat.send(text, attachments, editingItemId ?? undefined, () => {
      setInput('');
      setAttachments([]);
      setEditingItemId(null);
      setHistoryOpen(false);
    });
  };

  const sendGuidance = (mode: 'add' | 'change') => {
    const res = chat.guide(mode, guideText);
    if (res.ok) {
      setGuideText('');
      setGuideError('');
      setGuideOpen(false);
      return;
    }
    setGuideError(
      res.reason === 'empty'
        ? t('지시를 적어 주세요.', 'Write the instruction first.')
        : res.reason === 'stale'
          ? t('계획이 바뀌어 이 지시는 보내지 않았습니다. 다시 적어 주세요.', 'The plan changed, so this was not sent. Write it again.')
          : t('작업이 이미 끝나 전달하지 못했습니다.', 'The work already ended, so it was not delivered.'),
    );
  };

  // The tab the next request starts in: where the AI last worked, else the first picked, else the viewed one.
  const scope = target.scope;
  const tab = scope.find((x) => x.id === chat.currentTab) ?? scope[0] ?? (target.scopeIds.length ? null : target.viewing);
  const controllable = isControllableUrl(tab?.url);

  useEffect(() => {
    if (!translateOpen) return;
    setTrError('');
    const tabId = tab?.id;
    if (tabId == null || !controllable) {
      setTrStatus(undefined);
      return;
    }
    let alive = true;
    translateStatus(tabId)
      .then((s) => alive && setTrStatus(s))
      .catch(() => alive && setTrStatus(undefined));
    const onMsg = (msg: StatusMessage, sender: chrome.runtime.MessageSender) => {
      if (msg?.type === STATUS && sender.tab?.id === tabId) setTrStatus(msg.status);
    };
    chrome.runtime.onMessage.addListener(onMsg);
    return () => {
      alive = false;
      chrome.runtime.onMessage.removeListener(onMsg);
    };
  }, [translateOpen, tab?.id, tab?.url, controllable]);

  const toggleTranslate = async (cmd: 'text-on' | 'text-off' | 'images-on' | 'images-off') => {
    if (tab?.id == null || trBusy) return;
    setTrBusy(true);
    setTrError('');
    try {
      const s = (await sendTranslate(tab.id, cmd)) as TranslateStatus | undefined;
      if (s) setTrStatus(s);
    } catch (e) {
      setTrError((e as Error).message);
    } finally {
      setTrBusy(false);
    }
  };
  const tabLabel = (t: chrome.tabs.Tab) => {
    const name = t.title || t.url || i18n('새 탭', 'New tab');
    return name.length > 48 ? `${name.slice(0, 47)}…` : name;
  };
  const addable = tabs.filter((x) => x.id != null && !target.scopeIds.includes(x.id));
  const pick = (value: string) => {
    setPickNote('');
    if (!value) return;
    if (value === 'follow') return target.setScope([], 'user');
    // Picking a tab is the user's choice from then on, also for a tab the chat took by itself.
    const id = Number(value);
    if (target.pickTab(id)) return;
    // Another session took it meanwhile (the list offers none of theirs): say so, nothing was picked.
    const owner = ownerOf?.(id) ?? t('다른 세션', 'Another session');
    setPickNote(t(`이 탭은 ${owner}이(가) 쓰고 있어 넣지 않았습니다.`, `${owner} works in this tab, so it was not added.`));
  };

  // The controls are defined once. The classic screen puts them in the head row and the composer;
  // the session screen (session-screen §4) keeps the model and thinking in the composer and the rest under ⋯.
  const modelSelect = (
    <select
      data-testid="model-select"
      aria-label={t('모델', 'Model')}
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
  );
  const translateBtn = (
    <button
      className={`ghost${translateOpen ? ' active-btn' : ''}`}
      title={t('페이지·이미지 번역', 'Translate page & images')}
      data-testid="chat-translate-btn"
      onClick={() => {
        setMoreOpen(false);
        setTranslateOpen((v) => !v);
      }}
    >
      {sessionScreen ? t('번역', 'Translate') : t('번역', 'A/文')}
    </button>
  );
  const newChatBtn = (
    <button
      className="ghost"
      onClick={() => {
        setMoreOpen(false);
        setHistoryOpen(false);
        setEditingItemId(null);
        chat.reset();
      }}
      title={t('새 대화', 'New chat')}
      data-testid="new-chat"
      disabled={chat.running}
    >
      {t('새 대화', 'New chat')}
    </button>
  );
  const moreBtn = (
    <button
      className={`ghost${moreOpen ? ' active-btn' : ''}${sessionScreen ? ' tool-btn' : ''}`}
      title={sessionScreen ? t('더 보기', 'More') : t('내보내기', 'Export')}
      aria-label={sessionScreen ? t('더 보기', 'More') : t('내보내기', 'Export')}
      aria-expanded={moreOpen}
      data-testid="chat-more-btn"
      onClick={() => setMoreOpen((v) => !v)}
    >
      ⋯
    </button>
  );
  const exportButtons = (
    <>
      <button
        className="ghost"
        title={t('대화를 Markdown 파일로 저장', 'Save the chat as a Markdown file')}
        data-testid="export-chat"
        disabled={!chat.items.length}
        onClick={() => {
          setMoreOpen(false);
          downloadText(`palinurus-chat-${Date.now()}.md`, chatToMarkdown(chat.items, provider ? `${provider.name} · ${provider.model}` : undefined, chat.secrets), 'text/markdown');
        }}
      >
        {t('대화를 Markdown으로', 'Chat as Markdown')}
      </button>
      <button
        className="ghost"
        title={t('이 대화에서 수행한 동작을 Playwright 테스트 코드로 저장 (모델 없이 재실행)', 'Save the actions of this chat as a Playwright test (replay without a model)')}
        data-testid="export-playwright"
        disabled={!chat.items.some((it) => it.kind === 'tool' && (it.step || it.steps?.length))}
        onClick={() => {
          setMoreOpen(false);
          downloadText(`palinurus-chat-${Date.now()}.spec.ts`, chatToPlaywright(chat.items, provider ? `${provider.name} · ${provider.model}` : undefined, chat.secrets), 'text/plain');
        }}
      >
        {t('동작을 Playwright 코드로', 'Actions as Playwright')}
      </button>
    </>
  );
  const filesBtn = reloadFolders && (
    <button
      className={`ghost tool-btn${filesOpen ? ' active-btn' : ''}`}
      data-testid="chat-files-btn"
      onClick={() => {
        setMoreOpen(false);
        setFilesOpen((v) => !v);
      }}
      title={foldersToAllow(folders).length ? t('다시 허용해야 하는 폴더가 있습니다', 'A folder needs to be allowed again') : t('로컬 폴더 연결', 'Connect local folders')}
    >
      {t('폴더', 'Folders')}
      {foldersToAllow(folders).length > 0 ? (
        <span className="badge warn" data-testid="chat-files-needs-allow">
          {t('허용 필요', 'Allow')}
        </span>
      ) : folders.length > 0 ? (
        <span className="badge">{folders.length}</span>
      ) : null}
    </button>
  );
  const webBtn = (
    <button
      className={`ghost tool-btn web-toggle ${webOn ? 'on' : ''}`}
      data-testid="web-toggle"
      aria-pressed={webOn}
      disabled={chat.running || siteLimited}
      onClick={() => saveSettings({ ...settings, web: { ...settings.web, enabled: !webOn } })}
      title={
        siteLimited
          ? t('사이트 제한이 켜져 있어 웹 검색은 쓰지 않습니다 (설정 → 안전과 통제).', 'Web search is off while the site limit is on (Settings → Safety).')
          : webOn
            ? t('웹 검색 켜짐: AI가 필요하면 인터넷을 검색하고 페이지를 읽습니다. 누르면 끕니다.', 'Web search on: the AI may search the internet and read pages when it needs to. Click to turn off.')
            : t('웹 검색 꺼짐: AI는 현재 탭과 파일만 봅니다. 누르면 켭니다.', 'Web search off: the AI only sees the current tab and your files. Click to turn on.')
      }
    >
      {t('웹 검색', 'Web search')}
    </button>
  );
  const promptsInMenu = sessionScreen && chat.items.length > 0;
  const quickButtons = quickPrompts.length > 0 && !chat.running && (
    <div className="quick" data-testid="chat-quick-prompts">
      {quickPrompts.map((p) => (
        <button
          key={p}
          className="chip-btn"
          title={p}
          data-testid="quick-prompt"
          onClick={() => {
            setMoreOpen(false);
            setInput(p);
            inputEl.current?.focus();
          }}
        >
          {p.length > 26 ? p.slice(0, 25) + '…' : p}
        </button>
      ))}
    </div>
  );
  const morePopover = moreOpen && (
    <div className="popover-panel" data-testid="chat-more-popover">
      {promptsInMenu && quickButtons}
      {sessionScreen ? (
        <div className="row tight chat-more-items">
          {newChatBtn}
          {translateBtn}
          {webBtn}
          {filesBtn}
          {exportButtons}
        </div>
      ) : (
        <div className="row tight">{exportButtons}</div>
      )}
    </div>
  );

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
      {/* The session screen has no head row: recent chats are under ▾, a new conversation is ＋ or ⋯ (session-screen §2, §11). */}
      {!sessionScreen && (
        <div className="chat-head">
          {modelSelect}
          {translateBtn}
          <button
            className="ghost"
            title={t('최근 대화 목록 (최대 50개)', 'Recent chats (up to 50)')}
            data-testid="chat-history-btn"
            disabled={chat.running}
            onClick={() => setHistoryOpen((v) => !v)}
          >
            {t('기록', 'History')}
            {chat.sessions.length > 0 ? ` (${chat.sessions.length})` : ''}
          </button>
          {newChatBtn}
          {moreBtn}
        </div>
      )}
      {!sessionScreen && morePopover}
      {translateOpen && (
        <div className="popover-panel" data-testid="chat-translate-popover">
          <div className="row tight">
            <button
              className={trStatus?.text.on ? '' : 'ghost'}
              disabled={trBusy || !controllable || tab?.id == null}
              onClick={() => toggleTranslate(trStatus?.text.on ? 'text-off' : 'text-on')}
            >
              {trStatus?.text.on ? t('📄 페이지 번역 끄기', '📄 Stop page') : t('📄 페이지 번역', '📄 Translate page')}
            </button>
            <button
              className={trStatus?.images.on ? '' : 'ghost'}
              disabled={trBusy || !controllable || tab?.id == null}
              onClick={() => toggleTranslate(trStatus?.images.on ? 'images-off' : 'images-on')}
            >
              {trStatus?.images.on ? t('🖼 이미지 번역 끄기', '🖼 Stop images') : t('🖼 이미지 번역', '🖼 Translate images')}
            </button>
            <button
              className="ghost"
              data-testid="chat-translate-settings"
              onClick={() => {
                setTranslateOpen(false);
                openSettings('translate');
              }}
            >
              {t('옵션', 'Options')}
            </button>
          </div>
          {trError && <div className="attach-error">{trError}</div>}
        </div>
      )}
      {historyOpen && (
        <div className="history-drawer" data-testid="chat-history-drawer">
          <div className="history-head">
            <b>{t('최근 대화', 'Recent chats')}</b>
            <span className="spacer" />
            <button className="ghost small-btn" onClick={() => setHistoryOpen(false)}>
              ✕
            </button>
          </div>
          {!chat.sessions.length ? (
            <div className="hint small">{t('저장된 대화가 없습니다.', 'No saved chats yet.')}</div>
          ) : (
            <div className="history-list">
              {chat.sessions.map((s) => (
                <div key={s.id} className={`history-row${chat.currentSessionId === s.id ? ' active' : ''}`} data-testid="chat-history-item">
                  <button
                    className="history-open"
                    title={s.title}
                    onClick={() => {
                      if (onOpenRecent) onOpenRecent(s.id);
                      else chat.openSession(s.id);
                      setHistoryOpen(false);
                      setEditingItemId(null);
                    }}
                  >
                    <span className="history-title">{s.title}</span>
                    <small className="muted">{new Date(s.updatedAt).toLocaleDateString()}</small>
                  </button>
                  <button
                    className="ghost small-btn"
                    data-testid="chat-history-delete"
                    aria-label={t('삭제', 'Delete')}
                    disabled={chat.running}
                    onClick={() => chat.removeSession(s.id)}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      {/* The session screen shows the session's tabs in its work-target row instead (session-screen §2.4). */}
      {!sessionScreen && (
      <div className={`target ${controllable ? '' : 'warn'}`}>
        <span className={`target-label${scope.length ? ' scoped' : ''}`} data-testid="target">
          {scope.length ? (
            <>
              <span className="target-prefix">
                <span className={`pill ${controllable ? 'ok' : 'bad'}`}>{controllable ? t('📌 AI 탭', '📌 AI tabs') : t('제어 불가', 'No access')}</span>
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
              <span className={`pill ${controllable ? 'ok' : 'bad'}`}>{controllable ? t('✓ 대상 탭', '✓ Target') : t('제어 불가', 'No access')}</span> {tab.title || tab.url}
            </>
          ) : (
            t('대상 탭 없음', 'No target tab')
          )}
        </span>
        <select data-testid="target-select" title={t('AI가 보고 조작할 탭', 'The tabs the AI sees and operates')} value="" disabled={chat.running} onChange={(e) => pick(e.target.value)}>
          <option value="">{scope.length ? t('+ 탭 추가', '+ Add tab') : t('탭 고르기', 'Pick tabs')}</option>
          {scope.length > 0 && <option value="follow">{t('고정 해제 (보고 있는 탭 쓰기)', 'Unpin (use the tab I am viewing)')}</option>}
          <optgroup label={t('이 탭도 보기 (고정)', 'Also use this tab (pin)')}>
            {addable.map((x) => {
              // A session's tab is shown, but cannot be picked: it is that session's (§4).
              const owner = ownerOf?.(x.id!);
              return (
                <option key={x.id} value={x.id} disabled={owner !== undefined} data-owner={owner}>
                  📌 {tabLabel(x)}
                  {x.id === target.viewing?.id ? ` ${t('(보는 중)', '(viewing)')}` : ''}
                  {owner !== undefined ? ` · ${t(`${owner} 사용 중`, `in ${owner}`)}` : ''}
                </option>
              );
            })}
          </optgroup>
        </select>
      </div>
      )}
      {pickNote && (
        <div className="target-note warn" data-testid="pick-note">
          {pickNote}
        </div>
      )}
      {target.lockLost && (
        <div className="target-note warn" data-testid="target-note">
          {t('AI가 쓰던 탭이 닫혀서, 다음 요청은 지금 보고 있는 탭에서 합니다.', 'The tab the AI used was closed, so the next request uses the tab you are viewing.')}
        </div>
      )}
      {!sessionScreen && scope.length > 0 && !target.lockLost && (
        <div className="target-note" data-testid="target-note">
          {target.scopeBy === 'chat'
            ? t('이 대화는 이 탭에서 이어집니다. 다른 탭으로 가도 AI는 따라가지 않아요. 새 대화를 누르면 풀립니다.', 'This chat stays in this tab: the AI does not follow you to other tabs. New chat lets it go.')
            : scope.length === 1
              ? t('AI는 이 탭만 보고 조작합니다. 다른 탭이나 프로그램을 사용해도 됩니다.', 'The AI works only on this tab. You can use other tabs and apps meanwhile.')
              : t(`AI는 이 ${scope.length}개 탭만 보고 조작합니다. 다른 탭이나 프로그램을 사용해도 됩니다.`, `The AI works only on these ${scope.length} tabs. You can use other tabs and apps meanwhile.`)}
        </div>
      )}

      {/* Korean verification windows only: not offered in other languages. */}
      {!chat.running && getLang() === 'ko' && <IdentityChip viewing={target.tab} openSettings={openSettings} paused={!shown} />}
      <div className="messages" ref={listRef} data-testid="messages">
        {!chat.items.length && (
          <div className="empty">
            {!settings.providers.length ? (
              <>
                <p>{t('먼저 LLM을 연결하세요.', 'Connect an LLM first.')}</p>
                <button onClick={() => openSettings('models')}>{t('모델 연결하기', 'Connect a model')}</button>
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
          <Fragment key={it.id}>
          <Item
            item={it}
            showReasoning={settings.showReasoning !== false}
            canEdit={!chat.running && chat.ready && !chat.locked}
            onRate={chat.rateItem}
            photos={sessionScreen && it.kind === 'user' ? chat.photosOf(it.id) : undefined}
            onOpenPhoto={setBigPhoto}
            onRetry={(id) => {
              setEditingItemId(null);
              chat.retryItem(id);
            }}
            onEdit={(id) => {
              const prev = chat.editItem(id);
              if (prev != null) {
                setInput(prev.text);
                setAttachments(prev.attachments);
                setEditingItemId(id);
                inputEl.current?.focus();
              }
            }}
          />
          {chat.stuck?.afterId === it.id && <ChatStuckReport stuck={chat.stuck} />}
          </Fragment>
        ))}
        {chat.thinking && (
          <div className="msg thinking" data-testid="thinking">
            <span className="spinner" /> {t('생각 중…', 'Thinking…')}
          </div>
        )}
      </div>

      {sessionScreen && (
        <SessionPhotoRow
          photos={attachments.flatMap((a, i): PreviewPhoto[] => (a.image ? [{ id: String(i), name: a.name, url: a.image }] : []))}
          onRemove={(id) => setAttachments((xs) => xs.filter((_, j) => String(j) !== id))}
        />
      )}
      {attachments.some((a) => !sessionScreen || !a.image) && (
        <div className="attachments">
          {attachments.map((a, i) =>
            sessionScreen && a.image ? null : (
              <span key={i} className="chip">
                {a.image ? '🖼' : '📄'} {a.name} <small>{formatSize(a.size)}</small>
                <button onClick={() => setAttachments((xs) => xs.filter((_, j) => j !== i))} aria-label={t('제거', 'Remove')}>
                  ×
                </button>
              </span>
            ),
          )}
        </div>
      )}
      {attachError && <div className="attach-error">{attachError}</div>}

      {!promptsInMenu && quickButtons}
      {filesOpen && reloadFolders && (
        <div className="popover-panel files-popover" data-testid="chat-files-popover">
          <div className="history-head">
            <b>{t('연결된 폴더', 'Connected folders')}</b>
            <span className="spacer" />
            <button className="ghost small-btn" onClick={() => setFilesOpen(false)}>
              ✕
            </button>
          </div>
          <Files folders={folders} reload={reloadFolders} />
        </div>
      )}
      {editingItemId != null && (
        <div className="target-note row tight" data-testid="edit-note">
          <span>{t('메시지 수정 중 — 전송 시 해당 위치부터 다시 실행합니다 (브라우저 상태는 되돌리지 않음).', 'Editing message — sending will re-run from here (browser state is not reverted).')}</span>
          <span className="spacer" />
          <button
            className="ghost small-btn"
            data-testid="edit-cancel"
            onClick={() => {
              setEditingItemId(null);
              setInput('');
              setAttachments([]);
            }}
          >
            {t('취소', 'Cancel')}
          </button>
        </div>
      )}
      {chat.paused && (
        <div className="pause-bar" data-testid="pause-bar" role="alertdialog">
          <div className="pause-head">
            <b>
              {chat.paused.source === 'tool'
                ? t(
                    `⏸ 사용자 작업 필요 (${chat.paused.reason ?? 'other'})`,
                    `⏸ User action needed (${chat.paused.reason ?? 'other'})`,
                  )
                : t('⏸ 일시정지됨', '⏸ Paused')}
            </b>
            {chat.paused.message && <span className="pause-msg">{chat.paused.message}</span>}
          </div>
          <div className="row tight" style={{ flexWrap: 'wrap' }}>
            {chat.paused.choices ? chat.paused.choices.map((label, i) =>
              <button key={i} onClick={() => chat.paused?.resume(String(i + 1))}>{label}</button>
            ) : <>
            <input
              data-testid="pause-note"
              value={pauseNote}
              onChange={(e) => setPauseNote(e.target.value)}
              placeholder={t('AI에게 남길 메모 (선택: 예: 로그인 완료했어요)', 'Optional note for the AI (e.g. finished logging in)')}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  const note = pauseNote;
                  setPauseNote('');
                  chat.paused?.resume(note);
                }
              }}
            />
            <button
              data-testid="pause-resume"
              onClick={() => {
                const note = pauseNote;
                setPauseNote('');
                chat.paused?.resume(note);
              }}
            >
              {t('계속', 'Continue')}
            </button>
            </>}
            <button
              className="danger"
              data-testid="pause-stop"
              onClick={() => {
                setPauseNote('');
                chat.paused?.stop();
              }}
            >
              {t('중지', 'Stop')}
            </button>
          </div>
        </div>
      )}
      {sessionScreen && guideOpen && chat.running && (
        <div className="guidance-sheet" data-testid="guidance-sheet">
          <textarea data-testid="guidance-input" rows={3} value={guideText} placeholder={t('예) 모바일 화면도 확인해 줘', 'e.g. also check the mobile layout')} onChange={(e) => setGuideText(e.target.value)} />
          <p>{t('현재 동작이 끝나면 반영합니다. 변경하면 남은 계획과 이전 승인 요청을 취소합니다. 이미 한 조작은 되돌리지 않습니다.', 'Applied when the current action ends. A change cancels the rest of the plan and earlier approvals; what was done stays done.')}</p>
          {guideError && <div className="attach-error" data-testid="guidance-error">{guideError}</div>}
          <div className="row tight">
            <button data-testid="guidance-add" disabled={!guideText.trim()} onClick={() => sendGuidance('add')}>
              {t('지시 추가', 'Add instruction')}
            </button>
            <button data-testid="guidance-change" className="ghost" disabled={!guideText.trim()} onClick={() => sendGuidance('change')}>
              {t('남은 작업 변경', 'Change the rest')}
            </button>
            <button className="ghost" data-testid="guidance-close" onClick={() => setGuideOpen(false)}>
              {t('닫기', 'Close')}
            </button>
          </div>
        </div>
      )}
      {active && <ChatApproval chat={chat} />}
      {chat.captchaPending && <CaptchaCard pending={chat.captchaPending} testPrefix="captcha" />}
      {chat.unlockPending && <VaultUnlockCard pending={chat.unlockPending} testPrefix="vault-unlock" />}
      {chat.identityPending && <IdentityConfirm key={`${chat.identityPending.request.origin} ${chat.identityPending.request.suggestedId}`} pending={chat.identityPending} testPrefix="identity-confirm" />}
      {sessionScreen && busyNote && chat.running && (
        <div className="chat-busy-note" data-testid="chat-busy-note" role="status">
          {t('현재 작업이 끝나면 보낼 수 있습니다. 쓴 글은 초안으로 남습니다.', 'You can send this when the current work ends. Your text stays as a draft.')}
        </div>
      )}
      {sessionScreen && morePopover}
      <div className="composer">
        <textarea
          ref={inputEl}
          data-testid="chat-input"
          value={input}
          placeholder={sessionScreen ? t('메시지 입력…', 'Message…') : t('무엇을 할까요?', 'What should I do?')}
          title={t('Enter 전송, Shift+Enter 줄바꿈, 파일은 끌어다 놓기', 'Enter to send, Shift+Enter for a new line, drop files to attach')}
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
          rows={sessionScreen ? 1 : 2}
        />
        <div className={`composer-actions${sessionScreen ? ' ss-composer' : ''}`}>
          <input ref={fileRef} type="file" multiple hidden data-testid="attach-input" onChange={(e) => e.target.files && addFiles(e.target.files)} />
          <button className="ghost tool-btn" data-testid="attach-btn" onClick={() => fileRef.current?.click()} title={sessionScreen ? t('사진·파일 첨부', 'Attach a photo or file') : t('파일 첨부', 'Attach a file')} aria-label={sessionScreen ? t('사진·파일 첨부', 'Attach a photo or file') : t('파일 첨부', 'Attach a file')}>
            {sessionScreen ? <Icon name="image" /> : '＋'}
          </button>
          {sessionScreen ? (
            <>
              {modelSelect}
              <ThinkingSelect provider={provider} settings={settings} saveSettings={saveSettings} />
            </>
          ) : (
            <>
              {filesBtn}
              {webBtn}
            </>
          )}
          <span className="spacer" />
          {sessionScreen && moreBtn}
          {chat.running ? (
            <>
              {sessionScreen && (
                <button className={`ghost${guideOpen ? ' active-btn' : ''}`} data-testid="guidance-btn" aria-expanded={guideOpen} onClick={() => setGuideOpen((v) => !v)}>
                  {t('작업 지시', 'Instruct')}
                </button>
              )}
              {!chat.paused && (
                <button className="ghost" data-testid="pause-btn" disabled={chat.pauseRequested} onClick={chat.pause}>
                  {chat.pauseRequested ? t('대기 중…', 'Pausing…') : t('일시정지', 'Pause')}
                </button>
              )}
              <button className={sessionScreen ? 'send-round stop' : 'danger'} data-testid="stop" aria-label={t('중지', 'Stop')} title={t('중지', 'Stop')} onClick={chat.stop}>
                {sessionScreen ? <span className="stop-mark" aria-hidden="true" /> : t('중지', 'Stop')}
              </button>
            </>
          ) : (
            <button
              className={sessionScreen ? 'send-round' : undefined}
              data-testid="send"
              aria-label={t('보내기', 'Send')}
              onClick={submit}
              disabled={!input.trim() || chat.locked || !chat.ready}
              title={chat.locked ? t('자동화 화면에서 실행 중', 'Running in Automation') : sessionScreen ? t('보내기', 'Send') : ''}
            >
              {sessionScreen ? <Icon name="up" /> : t('보내기', 'Send')}
            </button>
          )}
        </div>
      </div>
      {sessionScreen && provider && <ChatUsageLine items={chat.items} local={answerModelOf(provider).local} />}
      {bigPhoto && <PhotoLightbox photo={bigPhoto} onClose={() => setBigPhoto(null)} />}
    </div>
  );
}
