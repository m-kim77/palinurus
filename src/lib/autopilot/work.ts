/**
 * The browser side of one try at an item: a fresh conversation on the run's tab, with the site
 * limit and the confirm gate always in force, ended by finish_item.
 */
import { runAgent } from '../agent/agent';
import { forgetCaptures } from '../files/captures';
import { loadStartPage } from '../agent/batch';
import { collectEvidence } from '../agent/evidence';
import { buildUserTurn } from '../agent/prompt';
import { siteRefusal, type SitePolicy } from '../agent/sites';
import type { ConfirmKind } from '../agent/tools';
import { describeCall } from '../agent/tool-labels';
import { BrowserController } from '../browser/actions';
import { consoleLog } from '../browser/console';
import type { SnapshotMemo } from '../browser/delta';
import { networkLog } from '../browser/network';
import { maskedUrl } from '../mask';
import { t } from '../i18n';
import { caseRequests, saveRequests, shouldSaveRequests, type SaveRequestsMode } from '../netruns/store';
import { createClient } from '../providers';
import type { ChatMessage, ProviderConfig } from '../providers/types';
import { autopilotConfirm } from './confirm';
import { judgeItem, type FinishCall, type WorkOutcome } from './judge';
import { firstUrl } from './parse';
import { itemPrompt } from './prompt';
import type { WorkInput } from './runner';
import { saveItemLog } from './store';
import type { ItemLog } from './types';

const OLLAMA_DEFAULT_CTX = 16384;
/** Model turns for the reminder when a model ended without finish_item. */
const REMINDER_STEPS = 2;
const REMINDER = 'You ended without calling finish_item. Call finish_item now with the result of this item; do nothing else.';
const TITLE_CHARS = 80;
/** The longest one try at an item may take, model calls and page loads together. */
const ITEM_TIMEOUT_MS = 10 * 60_000;

export interface WorkDeps {
  tabId: number;
  provider: ProviderConfig;
  sites: SitePolicy;
  saveRequestsMode: SaveRequestsMode;
  /** Shows a risky click in the panel and waits for the answer ('ask' runs). */
  ask: (what: string, kind: ConfirmKind, host?: string) => Promise<boolean>;
  /** Each tool call of the item in hand, for the progress screen. */
  onStep: (itemId: number, label: string) => void;
}

interface AgentEnd {
  reason: string;
  error?: string;
  answer: string;
}

/** Keeps the requests of a try that did not end well, as site tests do. Returns the id, or undefined. */
async function keepRequests(deps: WorkDeps, input: WorkInput, since: number, passed: boolean): Promise<string | undefined> {
  const status = passed ? 'pass' : 'fail';
  if (!shouldSaveRequests(deps.saveRequestsMode, status)) return undefined;
  const entries = caseRequests(networkLog.entries, deps.tabId, since);
  const lines = consoleLog.since(deps.tabId, since);
  if (!entries.length && !lines.length) return undefined;
  try {
    const saved = await saveRequests({ title: input.item.text.slice(0, TITLE_CHARS), suiteName: t('오토파일럿', 'Autopilot'), status, entries, console: lines });
    return saved.id;
  } catch {
    // The ledger row stands; only this evidence could not be kept (storage full).
    return undefined;
  }
}

/** Opens the item's own address, if it names one, and says why the item cannot start where the tab then is. */
async function openItem(browser: BrowserController, url: string | undefined, sites: SitePolicy): Promise<{ startResponse?: { url: string; status: number }; refused?: string }> {
  if (url) {
    const refused = siteRefusal(url, sites);
    if (refused) return { refused };
  }
  const startResponse = url ? await loadStartPage(browser, url) : undefined;
  // Where the tab really is now: a redirect, or the page an earlier item left, may be outside the limit.
  const here = (await browser.tab()).url ?? '';
  return { startResponse, refused: siteRefusal(here, sites) };
}

interface Talk {
  end: AgentEnd;
  finish?: FinishCall;
  /** The risky control the confirm gate refused, if any. */
  needsCheck?: string;
  steps: string[];
}

/** The conversation of one try: the agent until it stops, and one reminder when it forgot finish_item. */
async function converse(deps: WorkDeps, input: WorkInput, browser: BrowserController, signal: AbortSignal, tabUrl: string | undefined): Promise<Talk> {
  const { item, run } = input;
  const vision = !!deps.provider.vision;
  const memo: SnapshotMemo = {};
  const text = itemPrompt({ goal: run.goal, doneWhen: run.doneWhen, item: item.text, columns: run.columns, notes: input.notes, previous: input.previous });
  const turn = await buildUserTurn({ browser, tabUrl, attachPage: true, vision, attachments: [], text, memo });
  const history: ChatMessage[] = [{ role: 'user', content: turn.content, images: turn.images.length ? turn.images : undefined }];
  const talk: Talk = { end: { reason: 'error', answer: '' }, steps: [] };
  const client = createClient(deps.provider);

  const agent = async (maxSteps: number): Promise<AgentEnd> => {
    const end: AgentEnd = { reason: 'error', answer: '' };
    await runAgent({
      client,
      contextLimit: deps.provider.numCtx || (deps.provider.kind === 'ollama' ? OLLAMA_DEFAULT_CTX : undefined),
      ctx: {
        browser,
        folders: [],
        vision,
        signal,
        memo,
        // All three always on in autopilot, whatever the chat settings say.
        sites: deps.sites,
        confirm: autopilotConfirm({ risky: run.risky, allowed: run.allowedActions, ask: deps.ask, onStop: (what) => (talk.needsCheck = what) }),
        unattended: true,
        toolGroups: { qa: false, dev: false },
        finishItem: { columns: run.columns, submit: (f) => (talk.finish = f) },
      },
      history,
      maxSteps,
      stream: false,
      signal,
      onEvent: (e) => {
        if (e.type === 'assistant' && e.content) end.answer = e.content;
        if (e.type === 'tool-start') {
          const label = describeCall(e.call.name, e.call.arguments);
          talk.steps.push(label);
          deps.onStep(item.id, label);
        }
        if (e.type === 'tool-end' && e.output.label) talk.steps[talk.steps.length - 1] = e.output.label;
        if (e.type === 'done') {
          end.reason = e.reason;
          end.error = e.error;
        }
      },
    });
    return end;
  };

  try {
    talk.end = await agent(run.limits.steps);
    if (!talk.finish && talk.end.reason === 'answer' && !signal.aborted) {
      // Small models often write the result as text and forget the call: one reminder beats losing the item.
      history.push({ role: 'user', content: REMINDER });
      const again = await agent(REMINDER_STEPS);
      talk.end = { ...again, answer: again.answer || talk.end.answer };
    }
  } finally {
    // The item's captures (the shared no-caller bucket) end with its try, reminder included.
    forgetCaptures(undefined);
  }
  return talk;
}

export function createWork(deps: WorkDeps): (input: WorkInput) => Promise<WorkOutcome> {
  const tabGone = async () => !(await chrome.tabs.get(deps.tabId).catch(() => undefined));

  const attempt = async (input: WorkInput, signal: AbortSignal, timedOut: () => boolean): Promise<WorkOutcome> => {
    const { item, run } = input;
    const since = Date.now();
    const browser = new BrowserController(deps.tabId, signal);
    const opened = await openItem(browser, firstUrl(item.text), deps.sites);
    if (opened.refused) return { endReason: 'site-limit', error: opened.refused, serious: [] };
    const { end, finish, needsCheck, steps } = await converse(deps, input, browser, signal, (await browser.tab()).url);
    if (timedOut()) return { endReason: 'timeout', serious: [] };
    if (signal.aborted || end.reason === 'aborted') return { endReason: 'aborted', serious: [] };

    const offSites = end.reason === 'error' && /outside the allowed sites/i.test(end.error ?? '');
    const endTab = await browser.tab().catch(() => undefined);
    const outcome: WorkOutcome = {
      finish,
      endReason: offSites ? 'site-limit' : end.reason,
      error: end.error,
      needsCheck,
      // Only the run's own sites: an ad or analytics call that failed says nothing about the item.
      serious: collectEvidence(deps.tabId, since, endTab?.url, opened.startResponse, (url) => !siteRefusal(url, deps.sites)).serious,
    };
    const passed = judgeItem(outcome, run.columns).status === 'done';
    const log: ItemLog = {
      steps,
      endUrl: endTab?.url ? maskedUrl(endTab.url) : undefined,
      answer: end.answer || undefined,
      // The page as it was left, for the items someone will have to look at.
      screenshot: passed ? undefined : await browser.screenshot().catch(() => undefined),
    };
    const logged = await saveItemLog(run.id, item.id, log).then(
      () => true,
      () => false,
    );
    return { ...outcome, logged, requestsId: await keepRequests(deps, input, since, passed) };
  };

  return async (input) => {
    // A model server that hangs must not hold an unattended run for ever.
    const timer = AbortSignal.timeout(ITEM_TIMEOUT_MS);
    const timedOut = () => timer.aborted && !input.signal.aborted;
    try {
      const outcome = await attempt(input, AbortSignal.any([input.signal, timer]), timedOut);
      // Without the tab no item can be worked on: said as such, not as a failure of this item.
      return outcome.endReason !== 'answer' && (await tabGone()) ? { endReason: 'tab-gone', serious: [] } : outcome;
    } catch (e) {
      if (await tabGone()) return { endReason: 'tab-gone', serious: [] };
      if (timedOut()) return { endReason: 'timeout', serious: [] };
      throw e;
    }
  };
}
