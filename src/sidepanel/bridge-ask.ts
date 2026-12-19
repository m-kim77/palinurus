/**
 * Asking the user from an MCP call. The user is usually in the MCP client (a terminal, a chat
 * window), not looking at Chrome, so the question also shows as a notification and a mark on the
 * toolbar icon, and the call stops waiting after a while: the client then learns the user has
 * not answered yet and can tell them so, instead of hanging until its own time limit.
 */
import type { AskKind, AskOffer, ConfirmChoice } from '../lib/agent/allow';
import { reportAttention } from '../lib/badge';

/** How long an MCP call waits for Allow / Deny before telling the client to ask the user. */
export const ANSWER_WAIT_MS = 10 * 60_000;
/** A button name longer than this came from the page and is hard to read on the card: no rule is offered from it. */
export const MCP_RULE_NAME_MAX = 60;

export interface BridgePending {
  help?: { choices?: readonly string[]; tabId?: number; resume: (note?: string) => void };
  folders?: { items: { id: string; name: string; writable: boolean }[]; grant: (choices: import('../lib/delegate').FolderChoice[]) => void };
  what: string;
  kind: AskKind;
  client: string;
  site?: string;
  tab?: string;
  /** Offer "Don't ask again for this button on this site". */
  offerRule?: boolean;
  answer: (c: ConfirmChoice) => void;
}

interface BridgeAskOptions {
  what: string;
  kind: AskKind;
  client?: string;
  site?: string;
  tab?: string;
  offer?: AskOffer;
  signal: AbortSignal;
  /** Shows the approval card in the panel, or takes it away (null). */
  show: (p: BridgePending | null) => void;
  /** Draws the user's eye to the card; returns how to stop. */
  notify: () => () => void;
  waitMs?: number;
}

/** Why a call stopped waiting: not a decline, so the client may ask the user and call again. */
export function notAnsweredText(waitMs: number): string {
  const seconds = Math.round(waitMs / 1000);
  return `응답 없음. The user did not answer in the Palinurus side panel within ${seconds} seconds. The card has closed. Check the page before deciding whether to call the tool again.`;
}

export const PANEL_CLOSED = '패널 닫힘. Panel closed while waiting for input. The pending action was cancelled.';
export const waitingCards = new WeakSet<AbortSignal>();

/** Each card belongs to one live call. A captured answer cannot settle it twice or dismiss a later card. */
export function waitForCard<T>(
  signal: AbortSignal,
  cancelled: T,
  show: (answer: (value: T) => void) => () => void,
  waitMs = ANSWER_WAIT_MS,
): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return resolve(cancelled);
    const deadline = Date.now() + waitMs;
    let settled = false;
    let hide: (() => void) | undefined;
    const finish = (value: T, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      waitingCards.delete(signal);
      signal.removeEventListener('abort', abort);
      globalThis.window?.removeEventListener('pagehide', close);
      hide?.();
      if (error) reject(new Error(error));
      else resolve(value);
    };
    const close = () => finish(cancelled, PANEL_CLOSED);
    const abort = () => finish(cancelled);
    const timer = setTimeout(() => finish(cancelled, notAnsweredText(waitMs)), waitMs);
    waitingCards.add(signal);
    signal.addEventListener('abort', abort);
    globalThis.window?.addEventListener('pagehide', close);
    // A background panel's timer may be delayed beyond its deadline.
    hide = show(value => Date.now() >= deadline ? finish(cancelled, notAnsweredText(waitMs)) : finish(value));
    if (settled) hide();
  });
}

export function bridgeAsk({ what, kind, client = '', site, tab, offer, signal, show, notify, waitMs }: BridgeAskOptions): Promise<ConfirmChoice> {
  const offerRule = !!offer?.rule && what.length <= MCP_RULE_NAME_MAX;
  return waitForCard<ConfirmChoice>(signal, 'deny', (done) => {
    show({ what, kind, client, ...(site ? { site } : {}), ...(tab ? { tab } : {}), offerRule,
      answer: c => done(c === 'rule' && !offerRule ? 'once' : c) });
    const stop = notify();
    return () => { show(null); stop(); };
  }, waitMs);
}

let laneNotes = false;
/** The session screen tells the user about every wait itself (a notification naming the session, a counted badge): `attention` then stays quiet. */
export function setLaneNotes(on: boolean): void {
  laneNotes = on;
}

/** A notification and a badge status report to the service worker until the returned function is called. */
export function attention(noteId: string, message: string): () => void {
  if (laneNotes) return () => {};
  chrome.notifications
    ?.create(noteId, { type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon128.png'), title: 'Palinurus', message, requireInteraction: true })
    .catch(() => {});
  reportAttention(noteId, true);
  let cleared = false;
  return () => {
    if (cleared) return;
    cleared = true;
    chrome.notifications?.clear(noteId).catch(() => {});
    reportAttention(noteId, false);
  };
}
