import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { t } from '../../../lib/i18n';
import type { Conversation } from '../../../lib/native/protocol';
import type { TerminalController } from '../../terminal';
import { LimitsSection } from '../../sessions/LimitsSection';
import { limitRows } from '../../sessions/limit-rows';
import { PhotoLightbox } from '../../sessions/SessionPhotoRow';
import { isPhotoMime, MAX_SESSION_PHOTOS, type SessionPhoto } from '../../sessions/photos';
import { Markdown } from '../ChatMarkdown';
import './conversation.css';

export interface CliView {
  chat: boolean;
  rawOnly?: boolean;
  draft: string;
  attachments?: string[];
  scroll?: number;
  pending?: { previous: string; text: string; at: number };
  stopping?: boolean;
}

interface Props {
  composeOnly?: boolean;
  onUnavailable?: () => void;
  id: string;
  name: string;
  photos: readonly SessionPhoto[];
  onAttach: (files: File[]) => void;
  active: boolean;
  blocked: boolean;
  terminal: TerminalController;
  view: CliView;
  onRaw: () => void;
  onStop: () => void;
}

function RequestBubble({ text, photos }: { text: string; photos: readonly SessionPhoto[] }) {
  const [big, setBig] = useState<SessionPhoto>();
  const attached = photos.filter((p) => text.includes(p.path));
  return <div className="cli-user">
    {attached.map((p) => <button key={p.id} type="button" className="ss-photo-open" onClick={() => setBig(p)}>
      <img width="64" height="64" src={p.url} alt={p.name} />
    </button>)}
    {attached.reduce((s, p) => s.replace(p.path, ''), text).trim()}
    {big && attached.includes(big) && <PhotoLightbox photo={big} onClose={() => setBig(undefined)} />}
  </div>;
}

export function CliConversation({ composeOnly, onUnavailable, id, name, photos, onAttach, active, blocked, terminal, view, onRaw, onStop }: Props) {
  const [result, setResult] = useState<Conversation>();
  const [failed, setFailed] = useState(false);
  const [, redraw] = useState(0);
  const picker = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const read = terminal.conversation;
  useEffect(() => {
    if (composeOnly || !active || !read) return;
    let closed = false;
    let timer: ReturnType<typeof setTimeout>;
    setFailed(false);
    setResult(undefined);
    const poll = async () => {
      try {
        const snapshot = await read(id);
        if (closed) return;
        if (!snapshot.available) {
          onUnavailable?.();
          setFailed(true);
          return;
        }
        // A late assistant reply from the previous turn is not confirmation of our input.
        if (view.pending && snapshot.messages.some((m) => m.role === 'user' && m.text.trim() === view.pending?.text)
            && JSON.stringify(snapshot.messages.filter((m) => m.role === 'user')) !== view.pending.previous) view.pending = undefined;
        if (!snapshot.busy && !view.pending) view.stopping = false;
        setResult(snapshot);
        timer = setTimeout(poll, snapshot.busy || view.pending ? 750 : 1800);
      } catch {
        if (!closed) setFailed(true);
      }
    };
    void poll();
    return () => { closed = true; clearTimeout(timer); };
  }, [active, id, read, view, composeOnly]);

  useLayoutEffect(() => {
    const el = list.current;
    if (active && el && result) el.scrollTop = view.scroll ?? el.scrollHeight;
  }, [active, result, view]);

  const busy = !composeOnly && (!!result?.busy || !!view.pending);
  const manualOnly = !!view.pending && (failed || Date.now() - view.pending.at > 5000);
  const attachments = (view.attachments ?? []).filter((path) => photos.some((p) => p.path === path));
  const canSend = active && !failed && (composeOnly || !!result) && !busy && !blocked && (!!view.draft.trim() || attachments.length > 0);
  const send = () => {
    if (!canSend || view.pending) return;
    // A single explicit paste, never replayed on reconnect. Strip control keys (including ESC).
    const text = [...attachments, view.draft].join(' ').replace(/\r\n?/g, '\n').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '').trim();
    if (!text) return;
    if (!composeOnly && result) view.pending = { previous: JSON.stringify(result.messages.filter((m) => m.role === 'user')), text, at: Date.now() };
    view.draft = '';
    view.attachments = [];
    view.scroll = undefined;
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
    terminal.sendInput('\x1b[200~' + text + '\x1b[201~\r', id);
    redraw((n) => n + 1);
  };
  return (
    <section className={composeOnly ? 'cli-chat cli-compose-only' : 'cli-chat'} data-testid="cli-conversation">
      {!composeOnly && <div className="cli-messages" ref={list} role="log" onScroll={(e) => {
        const el = e.currentTarget;
        if (el.clientHeight) view.scroll = el.scrollHeight - el.clientHeight - el.scrollTop < 24 ? undefined : el.scrollTop;
      }}>
        {failed ? (
          <p>{t('대화를 확인할 수 없습니다. helper 버전과 세션을 확인하세요.', 'Conversation unavailable. Check the helper and session.')} <button className="ghost" onClick={onRaw}>{t('터미널 열기', 'Open terminal')}</button></p>
        ) : !result ? <p>{t('대화 불러오는 중…', 'Loading messages…')}</p> :
          !result.messages.length && !view.pending && <p>{t('아직 기록된 대화가 없습니다.', 'No messages recorded yet.')}</p>}
        {result?.messages.map((m, i) => m.role === 'user'
          ? <RequestBubble key={i} text={m.text} photos={photos} />
          : <article className="md" key={i}><strong>{name}</strong><Markdown text={m.text} /></article>)}
        {view.pending && <RequestBubble text={view.pending.text} photos={photos} />}
        {busy && <small role="status">{view.stopping ? t('중지 중…', 'Stopping…') : view.pending ? t('입력 확인 중…', 'Waiting for input…') : t('작업 중…', 'Working…')}</small>}
        {manualOnly && (
          <div className="cli-recover">
            <small>{t('전송 여부를 확인하지 못했습니다.', 'Input not confirmed.')}</small>
            <button className="ghost" onClick={onRaw}>{t('터미널 확인', 'Check Terminal')}</button>
            <button className="ghost" onClick={() => {
              if (!view.pending) return;
              view.draft = [view.pending.text, view.draft].filter(Boolean).join('\n');
              view.pending = undefined;
              view.stopping = false;
              redraw((n) => n + 1);
            }}>{t('초안으로 복원', 'Restore draft')}</button>
          </div>
        )}
      </div>}
      <div className="cli-compose">
        <input hidden type="file" multiple ref={picker} accept="image/png,image/jpeg,image/webp,image/gif"
          onChange={(e) => { onAttach(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
        <button type="button" className="cli-add" disabled={photos.length >= MAX_SESSION_PHOTOS}
          aria-label={t('사진 첨부', 'Attach photos')} title={t('사진 첨부', 'Attach photos')} onClick={() => picker.current?.click()}>＋</button>
        <textarea autoFocus={active && !blocked} rows={2}
          onPaste={(e) => {
            const files = Array.from(e.clipboardData.files).filter((file) => isPhotoMime(file.type));
            if (files.length) { e.preventDefault(); onAttach(files); }
          }} maxLength={12000} value={view.draft} data-testid="cli-draft"
          aria-label={t('메시지', 'Message')} placeholder={busy ? t('작업이 끝나면 보낼 수 있습니다', 'Send when finished') : t('메시지 입력', 'Message')}
          onChange={(e) => { view.draft = e.target.value; redraw((n) => n + 1); }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              e.preventDefault();
              send();
            }
          }} />
        {busy ? <button disabled={view.stopping} aria-label={t('작업 중단', 'Stop')} onClick={() => {
          if (!view.stopping) { view.stopping = true; onStop(); redraw((n) => n + 1); }
        }}>■</button> :
          <button disabled={!canSend} aria-label={t('보내기', 'Send')} onClick={send}>↑</button>}
      </div>
      {!composeOnly && <LimitsSection rows={limitRows(terminal.limits[id])} />}
    </section>
  );
}
