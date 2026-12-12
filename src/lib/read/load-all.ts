/**
 * load_all's loop: scroll the page to its end step by step, let the network settle, repeat
 * until neither the height nor the collected text grows for two rounds, or a limit is hit.
 */
import type { BrowserController } from '../browser/actions';
import type { ScrollState } from './injected-read';
import { emptyCollected, MAX_COLLECTED_CHARS, mergeText, stopReason, type Collected, type StopReason } from './collect';
import type { LoadAllArgs } from './limits';
import type { PageMark } from './store';
import { sleep } from '../timers';
import type { SitePolicy } from '../agent/sites';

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
  /** The site limit: text of frames it refuses is not collected. */
  sites?: SitePolicy;
}

/**
 * One scroll step that throws Navigated when the tab shows another document than the one loading
 * began on. The document's mark decides, not its address: feeds change their address with
 * pushState while you scroll and are still the same page.
 */
async function step(c: Ctx, mode: Parameters<BrowserController['scrollStep']>[0]): Promise<ScrollState> {
  let s: ScrollState;
  try {
    s = await c.b.scrollStep(mode);
  } catch (e) {
    // A closed tab is reported as itself; a page that could not be scripted mid-load has moved on.
    const tab = await c.b.tab();
    if (tab.url !== c.mark.url || tab.status === 'loading') throw new Navigated();
    throw e;
  }
  if (s.token !== c.mark.token) throw new Navigated();
  return s;
}

async function pageText(b: BrowserController, sites?: SitePolicy): Promise<string> {
  return (await b.fullText(0, -1, undefined, sites)).text;
}

/** Scrolls down a screen at a time to the current bottom, collecting the text at each step. */
async function scrollToEnd(c: Ctx, collected: Collected): Promise<Collected> {
  let out = collected;
  let pos = await step(c, 'none');
  for (let i = 0; !pos.atBottom && i < MAX_STEPS_PER_ROUND && Date.now() < c.deadline && out.chars < MAX_COLLECTED_CHARS && !c.signal?.aborted; i++) {
    pos = await step(c, 'step');
    await sleep(STEP_PAUSE_MS, c.signal);
    out = mergeText(out, await pageText(c.b, c.sites));
  }
  return out;
}

export async function loadAll(b: BrowserController, args: LoadAllArgs, signal?: AbortSignal, sites?: SitePolicy): Promise<LoadAllRun> {
  const started = Date.now();
  const maxMs = args.maxSeconds * 1000;
  const first = await b.scrollStep('top');
  const c: Ctx = { b, mark: { url: first.url, token: first.token }, deadline: started + maxMs, signal, sites };
  await sleep(STEP_PAUSE_MS, signal);
  const textBefore = await pageText(b, sites);
  let collected = mergeText(emptyCollected(), textBefore);
  let height = first.height;
  let chars = collected.chars;
  let rounds = 0;
  let stable = 0;
  let reason: StopReason | undefined;
  let scroller = first.scroller;
  try {
    for (;;) {
      reason = signal?.aborted ? 'stopped' : stopReason({ rounds, maxRounds: args.maxRounds, elapsedMs: Date.now() - started, maxMs, stable, chars });
      if (reason) break;
      collected = await scrollToEnd(c, collected);
      await b.settle(Math.max(0, Math.min(SETTLE_MAX_MS, c.deadline - Date.now())));
      const after = await step(c, 'none');
      collected = mergeText(collected, await pageText(b, sites));
      rounds++;
      scroller = after.scroller;
      const nextChars = collected.chars;
      stable = after.height > height || nextChars > chars ? 0 : stable + 1;
      height = after.height;
      chars = nextChars;
    }
    // A limit can stop it with more page below: the result promises the page is at its bottom.
    const end = await step(c, 'bottom');
    return { rounds, reason: reason ?? 'end reached', heightBefore: first.height, heightAfter: end.height, textBefore, textAfter: await pageText(b, sites), collected, mark: c.mark, scroller };
  } catch (e) {
    if (!(e instanceof Navigated)) throw e;
    // Text read after the navigation may belong to the next document: none of it is reported or kept.
    return { rounds, reason: 'page navigated', heightBefore: first.height, heightAfter: height, textBefore, textAfter: '', collected: emptyCollected(), mark: c.mark, scroller };
  }
}
