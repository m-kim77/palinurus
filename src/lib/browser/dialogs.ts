/**
 * JavaScript dialogs (alert / confirm / prompt / "leave this page?") block the
 * page until someone answers them, and in a background tab Chrome doesn't even
 * show them. While an AI run is active on a tab we answer them right away so
 * the run can't hang: alert and beforeunload get OK, confirm and prompt get
 * Cancel unless the current action explicitly asked to accept. The model is
 * told what happened. Outside a run, dialogs are left to the user.
 */
import { cut, shown, type MaskPolicy } from '../mask';
import { within } from '../read/deadline';
import { debuggerManager } from './debugger';

/** The longest dialog message quoted to the model, counted after masking. */
const MESSAGE_CHARS = 300;

interface DialogNote {
  type: string;
  message: string;
  accept: boolean;
  completion?: Promise<void>;
  reportedPending?: boolean;
  status: 'pending' | 'answered' | 'failed';
}

interface RunState {
  acceptNext: boolean;
  notes: DialogNote[];
  /** Runs watching the tab now: workspaces overlap, and the first to end must not stop the others' answers. */
  users: number;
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
    const message = String(params?.message ?? '').replace(/\s+/g, ' ');
    const accept = type === 'alert' || type === 'beforeunload' || run.acceptNext;
    const note: DialogNote = { type, message, accept, status: 'pending' };
    run.notes.push(note);
    note.completion = chrome.debugger
      .sendCommand({ tabId }, 'Page.handleJavaScriptDialog', type === 'prompt' && accept ? { accept, promptText: String(params?.defaultPrompt ?? '') } : { accept })
      .then(
        () => { note.status = 'answered'; },
        () => { note.status = 'failed'; },
      );
  });
}

/** The note for one dialog: its message masked under the tab's policy first, then cut. */
function noteText(n: DialogNote, policy: MaskPolicy): string {
  // A later action may be on a different site. Never re-emit the original message there.
  if (n.reportedPending) return 'Palinurus could not answer the earlier dialog. It may still be blocking the page.';
  const message = cut(shown('text', n.message, policy), MESSAGE_CHARS, () => '…');
  if (n.status === 'failed') return `Palinurus could not answer the ${n.type} dialog: "${message}". It may still be blocking the page.`;
  if (n.status === 'pending') return `The ${n.type} dialog may still be open: "${message}". No answer confirmed yet.`;
  if (n.type === 'alert') return `The page showed an alert: "${message}" (closed with OK).`;
  if (n.type === 'beforeunload') return 'The page asked "leave this page?" and it was answered Leave.';
  if (n.accept) return `The page asked (${n.type}): "${message}" — answered OK.`;
  return `The page asked (${n.type}): "${message}" — answered Cancel, so it did not go ahead. If the user really wants this, repeat the same action with accept_dialog=true.`;
}

export const dialogs = {
  /** Answer dialogs on this tab automatically until end() (one AI run). Runs that overlap on a tab share it. */
  begin(tabId: number) {
    listen();
    const run = runs.get(tabId);
    if (run) run.users += 1;
    else runs.set(tabId, { acceptNext: false, notes: [], users: 1 });
  },
  end(tabId: number) {
    const run = runs.get(tabId);
    if (!run) return;
    run.users -= 1;
    if (run.users <= 0) runs.delete(tabId);
  },
  /** Whether confirm/prompt dialogs during the next action are accepted. */
  setAccept(tabId: number, accept: boolean) {
    const run = runs.get(tabId);
    if (run) run.acceptNext = accept;
  },
  /** Give the current action a bounded chance to report the final result, even on its last step. */
  async waitForNotes(tabId: number, policy: MaskPolicy, signal?: AbortSignal): Promise<string[]> {
    const run = runs.get(tabId);
    if (!run) return [];
    const pending = run.notes.filter((n) => n.status === 'pending');
    if (pending.length) await within(Promise.all(pending.map((n) => n.completion)), 500, signal);
    return runs.get(tabId) === run ? dialogs.takeNotes(tabId, policy) : [];
  },
  /** Dialogs answered since the last call, masked under the policy of the tab's address. */
  takeNotes(tabId: number, policy: MaskPolicy): string[] {
    const run = runs.get(tabId);
    if (!run) return [];
    const notes: string[] = [];
    run.notes = run.notes.filter((n) => {
      if (!n.reportedPending || n.status === 'failed') notes.push(noteText(n, policy));
      if (n.status !== 'pending') return false;
      n.reportedPending = true;
      n.message = '';
      return true;
    });
    return notes;
  },
};
