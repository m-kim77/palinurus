import { PersonalCard } from './PersonalCard';
import { useEffect, useRef, useState } from 'react';
import type { LinkStatus } from '../../lib/bridge/link';
import { t } from '../../lib/i18n';
import { staleHubNotice } from '../../lib/bridge/stale-hub';
import type { BridgePending, BridgeRecord, BridgeState } from '../bridge';
import type { BridgeCard } from '../card-queue';
import { IdentityConfirm } from './IdentityConfirm';
import { VaultUnlockCard } from './VaultUnlock';
import { ConfirmButtons } from './ConfirmButtons';
import { CaptchaCard } from './CaptchaCard';
import { TabSlowCard } from './TabSlowCard';
import { HiddenItemsCard } from './HiddenItemsCard';

/** Where the bridge script is; the panel cannot know the checkout's path. */
const SCRIPT = '/path/to/palinurus/mcp-bridge/src/index.ts';

export function statusText(s: LinkStatus, port: number): { ok: boolean; text: string; notice?: string } {
  switch (s.state) {
    case 'off':
      return { ok: false, text: t('꺼짐', 'Off') };
    case 'connected':
      return { ok: true, text: t(`● 연결됨 (127.0.0.1:${port})`, `● Connected (127.0.0.1:${port})`), ...(s.staleHub ? { notice: staleHubNotice(s.staleHub) } : {}) };
    case 'waiting':
      return {
        ok: false,
        text: t(
          `브릿지를 기다리는 중 (127.0.0.1:${port}): Claude Code나 Codex를 실행하면 연결됩니다.`,
          `Waiting for the bridge (127.0.0.1:${port}): it connects when Claude Code or Codex runs.`,
        ),
      };
    case 'refused':
      return {
        ok: false,
        text:
          s.reason === 'auth'
            ? t('브릿지의 토큰이 다릅니다. 아래 토큰을 MCP 설정에 넣고 클라이언트를 다시 시작하세요.', 'The bridge has a different token. Put the token below in the MCP config and restart the client.')
            : s.reason === 'hub-auth'
              ? t(`포트 ${port}의 프로그램이 토큰을 증명하지 못해 연결하지 않았습니다.`, `The program on port ${port} could not prove it has the token, so the panel did not connect.`)
              : s.reason === 'busy'
                ? t('다른 창의 사이드 패널이 이미 연결돼 있습니다. 그쪽을 닫으면 연결됩니다.', 'The side panel of another window is already connected. Close it to connect this one.')
                : t('브릿지와 확장의 버전이 다릅니다. 둘 다 최신으로 맞추세요.', 'The bridge and the extension are different versions. Update both.'),
      };
  }
}

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

/** What Claude Code, Codex and other MCP clients did in the browser, newest last. */
export function BridgeView({ bridge, openSettings, embedded = false, canClear = true }: { bridge: BridgeState; openSettings?: () => void; embedded?: boolean; canClear?: boolean }) {
  const listRef = useRef<HTMLDivElement>(null);
  const st = statusText(bridge.status, bridge.port);
  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [bridge.records]);
  return (
    <div className={embedded ? 'bridge bridge-embedded' : 'chat bridge'}>
      <div className="chat-head">
        {embedded ? (
          <b className="small">{t('연결 로그', 'Activity log')}</b>
        ) : (
          <span className={`bridge-status ${st.ok ? 'ok' : ''}`} data-testid="bridge-view-status">
            {st.text}
          </span>
        )}
        {embedded && <span className="spacer" />}
        {!embedded && openSettings && (
          <button className="ghost" onClick={openSettings}>
            {t('설정', 'Settings')}
          </button>
        )}
        {canClear && (
          <button className="ghost" data-testid="bridge-clear" disabled={!bridge.records.length} onClick={bridge.clear}>
            {t('기록 지우기', 'Clear')}
          </button>
        )}
      </div>
      <div className="messages" ref={listRef} data-testid="bridge-log">
        {!bridge.records.length && (
          <div className="empty">
            <p>{t('Claude Code나 Codex가 이 브라우저에서 한 동작이 여기에 기록됩니다.', 'What Claude Code or Codex does in this browser is recorded here.')}</p>
            <p className="small">
              {t(
                'AI 탭(채팅 탭 위)과 사이트 제한이 그대로 적용되고, 결제·삭제·전송 버튼은 누르기 전에 여기서 물어봅니다.',
                'The AI tabs (above the chat) and the site limit apply as they are, and pay / delete / send buttons are asked about here first.',
              )}
            </p>
          </div>
        )}
        {bridge.records.map((r) => (
          <Record key={r.id} r={r} />
        ))}
      </div>
    </div>
  );
}

function Record({ r }: { r: BridgeRecord }) {
  const [open, setOpen] = useState(false);
  const failed = r.status === 'error' || r.status === 'declined';
  return (
    <div className={`msg tool ${failed ? 'error' : r.status}`} data-testid="bridge-record" data-status={r.status}>
      <button className="tool-line" onClick={() => setOpen(!open)}>
        <span className="tool-icon">{r.status === 'running' ? <span className="spinner" /> : r.status === 'ok' ? '✓' : '✕'}</span>
        <span className="bridge-client" data-testid="bridge-client">
          {r.client}
        </span>
        {r.label}
        {r.status === 'declined' && <small className="muted"> · {t('거부함', 'declined')}</small>}
        {r.images ? <small className="muted"> · 🖼</small> : null}
        <small className="muted tool-time">
          {r.tab ? `${r.tab} · ` : ''}
          {r.ms != null ? `${(r.ms / 1000).toFixed(1)}s · ` : ''}
          {clock(r.at)}
        </small>
      </button>
      {open && r.detail && <pre className="tool-detail">{r.detail}</pre>}
    </div>
  );
}

/** True while the MCP broker has any waiting approval / identity / vault / CAPTCHA card. The hidden-fields notice waits for no one. */
export function hasBridgeWaitingCard(bridge?: BridgeState, only?: (card: BridgeCard) => boolean): boolean {
  const waiting = (bridge?.cards ?? []).filter((card) => card.kind !== 'hiddenitems' && (!only || only(card)));
  return waiting.length > 0;
}

/**
 * Shown above every tab while an MCP client or a delegated run waits for the user: the first
 * waiting card only, the others after it in the order they came. Each card is its own element
 * (key = its id), so the click guard starts again whenever the card shown changes, and it says
 * whose it is.
 */
export function BridgeConfirmBar({ bridge, only }: { bridge: BridgeState; only?: (card: BridgeCard) => boolean }) {
  // With the session screen on, a card shows only on its own session's screen (`only`); the others wait behind the strip.
  const cards = only ? bridge.cards.filter(only) : bridge.cards;
  const head = cards[0];
  if (!head) return null;
  const more = cards.length - 1;
  return (
    <div className="bridge-card" key={head.id} data-testid="bridge-card" data-card-id={head.id}>
      <small className="muted bridge-card-owner" data-testid="bridge-card-owner">
        {head.owner.label}
        {more > 0 && <span data-testid="bridge-card-more">{t(` · 대기 ${more}건 더`, ` · ${more} more waiting`)}</span>}
      </small>
      <BridgeCardBody card={head} />
    </div>
  );
}

function BridgeCardBody({ card }: { card: BridgeCard }) {
  switch (card.kind) {
    case 'personal':
      return <PersonalCard pending={card.card} />;
    case 'captcha':
      return <CaptchaCard pending={card.card} testPrefix="bridge-captcha" />;
    case 'unlock':
      return <VaultUnlockCard pending={card.card} testPrefix="bridge-vault-unlock" />;
    case 'identity':
      return <IdentityConfirm pending={card.card} testPrefix="bridge-identity-confirm" />;
    case 'tabslow':
      return <TabSlowCard pending={card.card} />;
    case 'hiddenitems':
      return <HiddenItemsCard pending={card.card} testPrefix="bridge-hidden" />;
    case 'confirm':
      return <ConfirmCard p={card.card} />;
  }
}

function DelegateFolders({ p, folders }: { p: BridgePending; folders: NonNullable<BridgePending['folders']> }) {
  const [levels, setLevels] = useState<Record<string, 'none' | 'read' | 'write'>>({});
  return <div className="confirm-bar" role="alertdialog" data-testid="delegate-folders">
    <b>{p.client} · {t('이번 위임의 폴더 권한', 'Folders for this delegation')}</b>
    <div className="confirm-text">{p.what}</div>
    {folders.items.map((item) => <label className="row" key={item.id}>{item.name}
      <select value={levels[item.id] ?? 'none'} onChange={(e) => setLevels({ ...levels, [item.id]: e.target.value as 'none' | 'read' | 'write' })}>
        <option value="none">{t('사용 안 함', 'Off')}</option>
        <option value="read">{t('읽기 전용', 'Read only')}</option>
        {item.writable && <option value="write">{t('읽기 및 쓰기', 'Read and write')}</option>}
      </select>
    </label>)}
    <button onClick={() => folders.grant(folders.items.map(({ id }) => ({ id, access: levels[id] ?? 'none' })))}>{t('적용하고 시작', 'Apply and start')}</button>
    <button className="ghost" onClick={() => p.answer('deny')}>{t('취소', 'Cancel')}</button>
  </div>;
}

function ConfirmCard({ p }: { p: BridgePending }) {
  if (p.folders) return <DelegateFolders p={p} folders={p.folders} />;
  if (p.help) {
    const { tabId, choices, resume } = p.help;
    return <div className="confirm-bar" role="alertdialog" data-testid="delegate-help">
      <b>{p.client} · {p.tab} {t('도움 요청', 'Needs help')}</b>
      <div className="confirm-text" style={{ whiteSpace: 'pre-wrap' }}>{p.what}</div>
      <div className="row" style={{ flexWrap: 'wrap' }}>
        {!choices && tabId != null && <button className="ghost" onClick={() => void chrome.tabs.update(tabId, { active: true }).catch(() => {})}>{t('탭 보기', 'View tab')}</button>}
        {choices ? choices.map((label, i) => <button key={i} onClick={() => resume(String(i + 1))}>{label}</button>) :
          <button onClick={() => resume()}>{t('계속', 'Continue')}</button>}
        <button className="danger" onClick={() => p.answer('deny')}>{t('중지', 'Stop')}</button>
      </div>
    </div>;
  }
  return (
    <div className="confirm-bar" data-testid="bridge-confirm-bar" role="alertdialog">
      {(p.tab || p.site) && <small className="muted" data-testid="bridge-confirm-target" dir="ltr">{[p.tab, p.site].filter(Boolean).join(' · ')}</small>}
      <span className="confirm-text">
        {p.kind === 'upload'
          ? t(`${p.client}가 내 파일을 이 사이트에 올리려고 합니다`, `${p.client} is about to upload your file to this site`)
          : p.kind === 'eval'
            ? t(`${p.client}가 페이지에서 JavaScript를 실행하려고 합니다`, `${p.client} wants to run JavaScript on this page`)
            : p.kind === 'request'
              ? t(`${p.client}가 기록된 요청을 바꿔 다시 보내려고 합니다`, `${p.client} wants to send a recorded request again`)
              : t(`${p.client}가 누르려고 합니다`, `${p.client} is about to click`)}
        : {p.kind === 'eval' ? <pre className="eval-code">{p.what}</pre> : <b>{p.what}</b>}
      </span>
      <ConfirmButtons kind={p.kind} offerRule={p.offerRule} ruleSite={p.site} answer={p.answer} testPrefix="bridge-confirm" />
    </div>
  );
}

interface CopyBlockProps {
  text: string;
  /** What the block displays when that differs from what Copy takes (a hidden token). */
  shown?: string;
  /** A single long line (a shell command) is folded to the panel's width; Copy still takes one line. */
  wrap?: boolean;
  testId: string;
}

export function CopyBlock({ text, shown, wrap = false, testId }: CopyBlockProps) {
  const [copied, setCopied] = useState(false);
  return (
    <div className={wrap ? 'copy-block wrap' : 'copy-block'}>
      <pre data-testid={testId}>{shown ?? text}</pre>
      <button
        className="ghost"
        data-testid={`${testId}-copy`}
        onClick={async () => {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }}
      >
        {copied ? t('복사됨', 'Copied') : t('복사', 'Copy')}
      </button>
    </div>
  );
}

const HIDDEN_TOKEN = '••••••••';
/** A snippet as it is displayed while the token is hidden; Copy still takes the real one. */
export function hideToken(snippet: string, token: string): string {
  return token ? snippet.replaceAll(token, HIDDEN_TOKEN) : snippet;
}

/** One line that registers the bridge with Claude Code for the user: no environment variable to set. */
export function claudeAddCommand(port: number, token: string): string {
  return `claude mcp add palinurus --scope user -e PALINURUS_TOKEN=${token} -e PALINURUS_PORT=${port} -- node ${SCRIPT}`;
}

export function mcpJson(port: number): string {
  return JSON.stringify(
    { mcpServers: { 'palinurus': { command: 'node', args: [SCRIPT], env: { PALINURUS_TOKEN: '${PALINURUS_TOKEN}', PALINURUS_PORT: String(port) } } } },
    null,
    2,
  );
}

export function codexToml(port: number, token: string): string {
  return [
    '[mcp_servers.palinurus]',
    'command = "node"',
    `args = ["${SCRIPT}"]`,
    'tool_timeout_sec = 600',
    '',
    '[mcp_servers.palinurus.env]',
    `PALINURUS_TOKEN = "${token}"`,
    `PALINURUS_PORT = "${port}"`,
  ].join('\n');
}
