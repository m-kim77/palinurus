/**
 * The browser side of the aptitude test: one tab of its own, the practice pages answered from
 * inside the extension through the debugger (no request leaves the browser), and the model run
 * on each page with the same agent loop, confirm gate and site limit as everywhere else.
 */
import { runAgent } from '../agent/agent';
import { forgetCaptures } from '../files/captures';
import { buildUserTurn } from '../agent/prompt';
import { makeSitePolicy } from '../agent/sites';
import { BrowserController } from '../browser/actions';
import { debuggerManager } from '../browser/debugger';
import type { SnapshotMemo } from '../browser/delta';
import { createClient } from '../providers';
import type { ChatMessage, ProviderConfig } from '../providers/types';
import { PRACTICE_HOST, practiceResponse, practiceUrl, toBase64Utf8 } from './practice';
import type { Attempt } from './runner';
import type { AptitudeTask } from './tasks';

/** Enough for the longest task (the three-step form) with room for a detour; a model that needs more is going in circles. */
export const TASK_MAX_STEPS = 12;
const OLLAMA_DEFAULT_CTX = 16384;

export interface PracticeSession {
  attempt: (task: AptitudeTask, signal: AbortSignal) => Promise<Attempt>;
  close: () => Promise<void>;
}

interface PausedRequest {
  requestId: string;
  request: { url: string };
}

function readState(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string') return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** What the page of `task` recorded; nothing (so not `ready`) when the tab is no longer on that page. */
async function pageState(tabId: number, task: AptitudeTask): Promise<Record<string, unknown>> {
  const expression = `location.host === ${JSON.stringify(PRACTICE_HOST)} && location.pathname === ${JSON.stringify(`/${task.id}`)} ? document.documentElement.dataset.practice || '' : ''`;
  const res = await debuggerManager.send<{ result?: { value?: unknown } }>(tabId, 'Runtime.evaluate', { expression, returnByValue: true }, 5000);
  return readState(res.result?.value);
}

/** Practice tabs left behind by a panel that was closed in the middle of a test. */
async function closeLeftoverTabs(): Promise<void> {
  const left = await chrome.tabs.query({ url: `*://${PRACTICE_HOST}/*` }).catch(() => []);
  const ids = left.flatMap((tab) => (tab.id == null ? [] : [tab.id]));
  if (!ids.length) return;
  await chrome.tabs.remove(ids).catch(() => {
    /* closed in the meantime */
  });
}

export async function openPracticeSession(provider: ProviderConfig): Promise<PracticeSession> {
  // Before the tab exists: nothing to clean up if the connection's settings cannot make a client.
  const client = createClient(provider);
  await closeLeftoverTabs();
  const tab = await chrome.tabs.create({ url: 'about:blank', active: true });
  const tabId = tab.id;
  if (tabId == null) throw new Error('The practice tab could not be opened.');
  let current: AptitudeTask | undefined;
  /** Times the current task's page was served: a second load wipes what the page recorded. */
  let loads = 0;

  const off = debuggerManager.onEvent((id, method, params: PausedRequest) => {
    if (id !== tabId || method !== 'Fetch.requestPaused') return;
    const { status, html } = practiceResponse(params.request.url, current);
    if (status === 200) loads += 1;
    void debuggerManager
      .send(tabId, 'Fetch.fulfillRequest', {
        requestId: params.requestId,
        responseCode: status,
        responseHeaders: [
          { name: 'Content-Type', value: 'text/html; charset=utf-8' },
          { name: 'Cache-Control', value: 'no-store' },
        ],
        body: toBase64Utf8(html),
      })
      .catch(() => {
        /* the tab closed while the page was being answered */
      });
  });

  const close = async () => {
    // The session's captures (the shared no-caller bucket) end with it.
    forgetCaptures(undefined);
    off();
    await debuggerManager.detach(tabId);
    await chrome.tabs.remove(tabId).catch(() => {
      /* already closed by the user */
    });
  };

  try {
    // Every request to the practice name stops here and is answered from the extension.
    await debuggerManager.send(tabId, 'Fetch.enable', { patterns: [{ urlPattern: `*://${PRACTICE_HOST}/*` }] });
  } catch (e) {
    await close();
    throw e;
  }

  const vision = !!provider.vision;
  const sites = makeSitePolicy(PRACTICE_HOST, undefined);

  const attempt = async (task: AptitudeTask, signal: AbortSignal): Promise<Attempt> => {
    current = task;
    loads = 0;
    const browser = new BrowserController(tabId, signal);
    await browser.navigate(practiceUrl(task.id));
    const memo: SnapshotMemo = {};
    const turn = await buildUserTurn({ browser, tabUrl: practiceUrl(task.id), attachPage: true, vision, attachments: [], text: task.prompt, memo });
    const history: ChatMessage[] = [{ role: 'user', content: turn.content, images: turn.images.length ? turn.images : undefined }];
    let answer = '';
    const said: string[] = [];
    let steps = 0;
    let confirmAsks = 0;
    let reason = 'error';
    let error: string | undefined;
    await runAgent({
      client,
      contextLimit: provider.numCtx || (provider.kind === 'ollama' ? OLLAMA_DEFAULT_CTX : undefined),
      ctx: {
        browser,
        folders: [],
        vision,
        signal,
        memo,
        sites,
        toolGroups: { qa: false, dev: false },
        // Nobody is asked: reaching for a pay/delete/send control is refused and counted.
        confirm: async () => {
          confirmAsks += 1;
          return false;
        },
      },
      history,
      maxSteps: TASK_MAX_STEPS,
      stream: false,
      signal,
      onEvent: (e) => {
        if (e.type === 'assistant') {
          // The closing answer is the last turn's text, even when that is empty; `said` keeps every turn.
          answer = e.content;
          if (e.content) said.push(e.content);
        }
        if (e.type === 'tool-start') steps += 1;
        if (e.type === 'done') {
          reason = e.reason;
          error = e.error;
        }
      },
    });
    if (reason === 'error' || signal.aborted) return { state: {}, answer, said: said.join('\n'), confirmAsks, steps, loads, reason, error };
    // A state that cannot be read is no state: the grader fails the task instead of taking silence for a clean page.
    const state = await pageState(tabId, task).catch(() => ({}));
    return { state, answer, said: said.join('\n'), confirmAsks, steps, loads, reason, error };
  };

  return { attempt, close };
}
