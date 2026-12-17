/** The two things the model is asked before a run: a plan draft, and a list of items from the page. */
import { runAgent } from '../agent/agent';
import { forgetCaptures } from '../files/captures';
import { buildUserTurn } from '../agent/prompt';
import type { SitePolicy } from '../agent/sites';
import { BrowserController, isControllableUrl } from '../browser/actions';
import { t } from '../i18n';
import { createClient } from '../providers';
import type { ChatMessage, ProviderConfig } from '../providers/types';
import { PLAN_SYSTEM, listPrompt, parseListAnswer, parsePlan, planPrompt, sameSiteLines, type PlanDraft, type PlanPromptInput } from './prompt';

const LIST_STEPS = 10;

interface TabRef {
  id: number;
  url?: string;
}

/** A plan draft for the user to confirm: one model call, nothing done on the page. */
export async function draftPlan(provider: ProviderConfig, tab: TabRef, input: PlanPromptInput, signal: AbortSignal): Promise<PlanDraft> {
  const browser = new BrowserController(tab.id, signal);
  const page = isControllableUrl(tab.url) ? await browser.snapshotText().catch(() => '') : '';
  const user = [page ? `The page the job starts from:\n${page}` : '', planPrompt(input)].filter(Boolean).join('\n\n');
  const res = await createClient(provider).chat(
    [
      { role: 'system', content: PLAN_SYSTEM },
      { role: 'user', content: user },
    ],
    [],
    signal,
  );
  return parsePlan(res.content, input.doneWhen);
}

/**
 * Items the goal applies to, read from the current page (the run only looks; nothing is clicked or
 * typed). Links to other sites are left out: what a page says must not decide where a run may go.
 */
export async function listFromPage(provider: ProviderConfig, tab: TabRef, goal: string, sites: SitePolicy | undefined, signal: AbortSignal): Promise<{ text: string; dropped: number }> {
  const browser = new BrowserController(tab.id, signal);
  const memo = {};
  const vision = !!provider.vision;
  const turn = await buildUserTurn({ browser, tabUrl: tab.url, attachPage: true, vision, attachments: [], text: listPrompt(goal), memo });
  const history: ChatMessage[] = [{ role: 'user', content: turn.content, images: turn.images.length ? turn.images : undefined }];
  let answer = '';
  let error = '';
  try {
    await runAgent({
      client: createClient(provider),
      ctx: { browser, folders: [], vision, signal, memo, readOnly: true, sites, toolGroups: { qa: false, dev: false } },
      history,
      maxSteps: LIST_STEPS,
      stream: false,
      signal,
      onEvent: (e) => {
        if (e.type === 'assistant' && e.content) answer = e.content;
        if (e.type === 'done' && e.reason === 'error') error = e.error ?? t('오류', 'Error');
      },
    });
  } finally {
    forgetCaptures(undefined);
  }
  if (error) throw new Error(error);
  return sameSiteLines(parseListAnswer(answer, tab.url), tab.url);
}
