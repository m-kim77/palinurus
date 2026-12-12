/**
 * load_all's loop: scroll the page to its end step by step, let the network settle, repeat
 * until neither the height nor the collected text grows for two rounds, or a limit is hit.
 */
import type { BrowserController } from '../browser/actions';
import type { ScrollState } from './injected-read';
import { collectedText, emptyCollected, mergeText, stopReason, type Collected, type StopReason } from './collect';
import type { LoadAllArgs } from './limits';
import type { PageMark } from './store';
import { sleep } from '../timers';

/** Pause after each scroll step for the page to render what came into view (virtualized lists). */
const STEP_PAUSE_MS = 150;
/** Scroll steps at most per round before letting the network settle anyway. */
const MAX_STEPS_PER_ROUND = 60;
/** Longest wait for the network to settle in one round. */
const SETTLE_MAX_MS = 10_000;

export interface LoadAllRun {
  rounds: number;
  reason: StopReason;
  heightBefore: number;
  heightAfter: number;
  textBefore: string;
  textAfter: string;
  collected: Collected;
  mark: PageMark;
  scroller: string;
}

class Navigated extends Error {}

interface Ctx {
  b: BrowserController;
  mark: PageMark;
  deadline: number;
  signal?: AbortSignal;
}

/** One scroll step that throws Navigated when the tab shows another document than the one loading began on. */
async function step(c: Ctx, mode: Parameters<BrowserController['scrollStep']>[0]): Promise<ScrollState> {
  let s: ScrollState;
  try {
    s = await c.b.scrollStep(mode);
  } catch (e) {
    const url = (await c.b.tab().catch(() => undefined))?.url;
    if (url !== c.mark.url) throw new Navigated();
    throw e;
  }
  if (s.token !== c.mark.token || s.url !== c.mark.url) throw new Navigated();
  return s;
}

async function pageText(b: BrowserController): Promise<string> {
  return (await b.fullText(0, -1)).text;
}

/** Scrolls down a screen at a time to the current bottom, collecting the text at each step. */
async function scrollToEnd(c: Ctx, collected: Collected): Promise<Collected> {
  let out = collected;
  let pos = await step(c, 'none');
  for (let i = 0; !pos.atBottom && i < MAX_STEPS_PER_ROUND && Date.now() < c.deadline && !c.signal?.aborted; i++) {
    pos = await step(c, 'step');
    await sleep(STEP_PAUSE_MS, c.signal);
    out = mergeText(out, await pageText(c.b));
  }
  return out;
}

export async function loadAll(b: BrowserController, args: LoadAllArgs, signal?: AbortSignal): Promise<LoadAllRun> {
  const started = Date.now();
  const maxMs = args.maxSeconds * 1000;
  const first = await b.scrollStep('top');
  const c: Ctx = { b, mark: { url: first.url, token: first.token }, deadline: started + maxMs, signal };
  await sleep(STEP_PAUSE_MS, signal);
  const textBefore = await pageText(b);
  let collected = mergeText(emptyCollected(), textBefore);
  let height = first.height;
  let chars = collectedText(collected).length;
  let rounds = 0;
  let stable = 0;
  let reason: StopReason | undefined;
  let scroller = first.scroller;
  try {
    for (;;) {
      reason = signal?.aborted ? 'stopped' : stopReason({ rounds, maxRounds: args.maxRounds, elapsedMs: Date.now() - started, maxMs, stable });
      if (reason) break;
      collected = await scrollToEnd(c, collected);
      await b.settle(Math.max(0, Math.min(SETTLE_MAX_MS, c.deadline - Date.now())));
      const after = await step(c, 'none');
      collected = mergeText(collected, await pageText(b));
      rounds++;
      scroller = after.scroller;
      const nextChars = collectedText(collected).length;
      stable = after.height > height || nextChars > chars ? 0 : stable + 1;
      height = after.height;
      chars = nextChars;
    }
    // A limit can stop it with more page below: the result promises the page is at its bottom.
    const end = await step(c, 'bottom');
    return { rounds, reason: reason ?? 'end reached', heightBefore: first.height, heightAfter: end.height, textBefore, textAfter: await pageText(b), collected, mark: c.mark, scroller };
  } catch (e) {
    if (!(e instanceof Navigated)) throw e;
    return { rounds, reason: 'page navigated', heightBefore: first.height, heightAfter: height, textBefore, textAfter: '', collected, mark: c.mark, scroller };
  }
}
