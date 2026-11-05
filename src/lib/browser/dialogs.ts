/**
 * JavaScript dialogs (alert / confirm / prompt / "leave this page?") block the
 * page until someone answers them, and in a background tab Chrome doesn't even
 * show them. While an AI run is active on a tab we answer them right away so
 * the run can't hang: alert and beforeunload get OK, confirm and prompt get
 * Cancel unless the current action explicitly asked to accept. The model is
 * told what happened. Outside a run, dialogs are left to the user.
 */
import { debuggerManager } from './debugger';

interface RunState {
  acceptNext: boolean;
  notes: string[];
}

const runs = new Map<number, RunState>();
let listening = false;

function listen() {
  if (listening) return;
  listening = true;
  debuggerManager.onEvent((tabId, method, params) => {
    if (method !== 'Page.javascriptDialogOpening') return;
    const run = runs.get(tabId);
    if (!run) return;
    const type = String(params?.type ?? 'alert');
    const message = String(params?.message ?? '').replace(/\s+/g, ' ').slice(0, 300);
    const accept = type === 'alert' || type === 'beforeunload' || run.acceptNext;
    chrome.debugger
      .sendCommand({ tabId }, 'Page.handleJavaScriptDialog', type === 'prompt' && accept ? { accept, promptText: String(params?.defaultPrompt ?? '') } : { accept })
      .catch(() => {});
    run.notes.push(
      type === 'alert'
        ? `The page showed an alert: "${message}" (closed with OK).`
        : type === 'beforeunload'
          ? 'The page asked "leave this page?" and it was answered Leave.'
          : accept
            ? `The page asked (${type}): "${message}" — answered OK.`
            : `The page asked (${type}): "${message}" — answered Cancel, so it did not go ahead. If the user really wants this, repeat the same action with accept_dialog=true.`,
    );
  });
}

export const dialogs = {
  /** Answer dialogs on this tab automatically until end() (one AI run). */
  begin(tabId: number) {
    listen();
    runs.set(tabId, { acceptNext: false, notes: [] });
  },
  end(tabId: number) {
    runs.delete(tabId);
  },
  /** Whether confirm/prompt dialogs during the next action are accepted. */
  setAccept(tabId: number, accept: boolean) {
    const run = runs.get(tabId);
    if (run) run.acceptNext = accept;
  },
  /** Dialogs answered since the last call. */
  takeNotes(tabId: number): string[] {
    const run = runs.get(tabId);
    if (!run) return [];
    const notes = run.notes;
    run.notes = [];
    return notes;
  },
};
