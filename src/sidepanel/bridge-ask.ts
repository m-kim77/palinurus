/**
 * Asking the user from an MCP call. The user is usually in the MCP client (a terminal, a chat
 * window), not looking at Chrome, so the question also shows as a notification and a mark on the
 * toolbar icon, and the call stops waiting after a while: the client then learns the user has
 * not answered yet and can tell them so, instead of hanging until its own time limit.
 */
import type { AskKind, AskOffer, ConfirmChoice } from '../lib/agent/allow';

/** How long an MCP call waits for Allow / Deny before telling the client to ask the user. */
export const ANSWER_WAIT_MS = 90_000;
/** A button name longer than this came from the page and is hard to read on the card: no rule is offered from it. */
export const MCP_RULE_NAME_MAX = 60;

export interface BridgePending {
  what: string;
  kind: AskKind;
  client: string;
  /** The page's host, offered for "always allow on this site". */
  host?: string;
  /** Offer "Don't ask again for this button on this site". */
  offerRule?: boolean;
  answer: (c: ConfirmChoice) => void;
}

interface BridgeAskOptions {
  what: string;
  kind: AskKind;
  client?: string;
  host?: string;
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
  return (
    `Not done: the user did not answer the approval request in the Palinurus side panel within ${seconds} seconds; ` +
    'they are probably looking at this chat, not at Chrome. Nothing was clicked or sent. Tell the user to open the ' +
    'Palinurus side panel in Chrome and press Allow there when it appears, then call the tool again.'
  );
}

/** Shows the approval card and resolves with the user's answer; rejects if none comes in time. */
export function bridgeAsk({ what, kind, client = '', host, offer, signal, show, notify, waitMs = ANSWER_WAIT_MS }: BridgeAskOptions): Promise<ConfirmChoice> {
  const offerRule = !!offer?.rule && what.length <= MCP_RULE_NAME_MAX;
  return new Promise<ConfirmChoice>((resolve, reject) => {
    // Stopped while the allowed sites were read: an abort listener added now would never fire.
    if (signal.aborted) return resolve('deny');
    let stopNotice = () => {};
    const finish = () => {
      clearTimeout(timer);
      show(null);
      signal.removeEventListener('abort', onAbort);
      stopNotice();
    };
    const done = (c: ConfirmChoice) => {
      finish();
      // A rule is made only where the card offered it.
      resolve(c === 'rule' && !offerRule ? 'once' : c);
    };
    const onAbort = () => done('deny');
    const timer = setTimeout(() => {
      finish();
      reject(new Error(notAnsweredText(waitMs)));
    }, waitMs);
    signal.addEventListener('abort', onAbort);
    show({ what, kind, client, host, offerRule, answer: done });
    stopNotice = notify();
  });
}

const BADGE = '!';
const BADGE_COLOR = '#b26a00';
let waiting = 0;
/** What the icon showed before (an automation result, say), put back once nothing waits. */
let before: Promise<string> = Promise.resolve('');

/** A notification and a mark on the toolbar icon until the returned function is called. */
export function attention(noteId: string, message: string): () => void {
  chrome.notifications
    ?.create(noteId, { type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon128.png'), title: 'Palinurus', message, requireInteraction: true })
    .catch(() => {});
  if (waiting++ === 0) {
    before = (chrome.action?.getBadgeText({}) ?? Promise.resolve('')).catch(() => '').then((text) => (text === BADGE ? '' : text));
    void before.then(() => Promise.all([chrome.action?.setBadgeBackgroundColor({ color: BADGE_COLOR }), chrome.action?.setBadgeText({ text: BADGE })])).catch(() => {});
  }
  let cleared = false;
  return () => {
    if (cleared) return;
    cleared = true;
    chrome.notifications?.clear(noteId).catch(() => {});
    if (--waiting === 0) void before.then((text) => chrome.action?.setBadgeText({ text })).catch(() => {});
  };
}
