/**
 * load_all's loop: scroll the page toward its end (the bottom, or the top for pages that grow
 * upward) step by step, let the network settle, repeat until neither the height nor the collected
 * text grows for two rounds, or a limit is hit. The time limit is hard: every wait is cut to the
 * time left.
 */
import type { BrowserController } from '../browser/actions';
import type { ScrollMode, ScrollState } from './injected-read';
import { emptyCollected, MAX_COLLECTED_CHARS, mergeText, mergeTextFront, startRowsDropped, stopReason, type Collected, type StopReason } from './collect';
import { remainingMs, within } from './deadline';
import type { LoadAllArgs, LoadDirection } from './limits';
import type { PageMark } from './store';
import { sleep } from '../timers';
import type { SitePolicy } from '../agent/sites';

/** Pause after each scroll step for the page to render what came into view (virtualized lists). */
const STEP_PAUSE_MS = 150;
/** Scroll steps at most per round before letting the network settle anyway. */
const MAX_STEPS_PER_ROUND = 60;
/** Longest wait for the network to settle in one round. */
const SETTLE_MAX_MS = 10_000;
/** Longest wait for the closing text read, which runs after the time limit too. */
const END_READ_MS = 800;
/** A scroll step may take this much past the time left (a step is quick unless the page is stuck). */
const STEP_GRACE_MS = 500;

export interface LoadAllRun {
  rounds: number;
  reason: StopReason;
  direction: LoadDirection;
  heightBefore: number;
  heightAfter: number;
  /** Where the page was scrolled when loading began (after from_top's jump). */
  startTop: number;
  /** Rows the page showed at the start were gone by the end (see startRowsDropped). */
  startRowsDropped: boolean;
  textBefore: string;
  textAfter: string;
  collected: Collected;
  mark: PageMark;
  scroller: string;
}

class Navigated extends Error {}
/** A scroll step did not come back within the time left: the page is stuck in a script. */
class TimeUp extends Error {}

/** The parts of the loop that depend on which way it loads. */
interface Way {
  step: ScrollMode;
  /** One step the other way, to leave the end and arrive at it again. */
  back: ScrollMode;
  end: ScrollMode;
  atEnd: (s: ScrollState) => boolean;
  merge: (c: Collected, text: string) => Collected;
}

const WAYS: Record<LoadDirection, Way> = {
  down: { step: 'step', back: 'stepUp', end: 'bottom', atEnd: (s) => s.atBottom, merge: mergeText },
  up: { step: 'stepUp', back: 'step', end: 'top', atEnd: (s) => s.atTop, merge: mergeTextFront },
};

interface Ctx {
  b: BrowserController;
  mark: PageMark;
  deadline: number;
  way: Way;
  signal?: AbortSignal;
  /** The site limit: text of frames it refuses is not collected. */
  sites?: SitePolicy;
}

const left = (c: Ctx, cap?: number) => remainingMs(c.deadline, Date.now(), cap);

/**
 * One scroll step that throws Navigated when the tab shows another document than the one loading
 * began on. The document's mark decides, not its address: feeds change their address with
 * pushState while you scroll and are still the same page.
 */
async function step(c: Ctx, mode: ScrollMode, ms = left(c) + STEP_GRACE_MS): Promise<ScrollState> {
  let s: ScrollState;
  try {
    const r = await within(c.b.scrollStep(mode), ms, c.signal);
    if (!r.done) throw new TimeUp();
    s = r.value;
  } catch (e) {
    if (e instanceof TimeUp) throw e;
    // A closed tab is reported as itself; a page that could not be scripted mid-load has moved on.
    const tab = await c.b.tab();
    if (tab.url !== c.mark.url || tab.status === 'loading') throw new Navigated();
    throw e;
  }
  if (s.token !== c.mark.token) throw new Navigated();
  return s;
}

function pageText(b: BrowserController, sites?: SitePolicy): Promise<string> {
  return b.fullText(0, -1, undefined, sites).then((r) => r.text);
}

/** The page text, waited for at most `ms`; `fallback` (the last text read) when the time ran out. */
async function readText(c: Ctx, ms: number, fallback: string): Promise<string> {
  if (ms <= 0) return fallback;
  const r = await within(pageText(c.b, c.sites), ms, c.signal);
  return r.done ? r.value : fallback;
}

/**
 * Scrolls a screen at a time to the current end, collecting the text at each step. `nudge`: the
 * round before brought nothing. A page that already sits at its end gets no scroll event, so a
 * loader that missed the arrival (a throttled handler, a busy flag) would never be asked again:
 * the view steps away from the end first and arrives at it anew.
 */
async function scrollToEnd(c: Ctx, start: { collected: Collected; live: string }, nudge: boolean): Promise<{ collected: Collected; live: string }> {
  let { collected, live } = start;
  let pos = await step(c, 'none');
  if (nudge && c.way.atEnd(pos) && left(c) > 0 && !c.signal?.aborted) {
    pos = await step(c, c.way.back);
    await sleep(left(c, STEP_PAUSE_MS), c.signal);
  }
  for (let i = 0; !c.way.atEnd(pos) && i < MAX_STEPS_PER_ROUND && left(c) > 0 && collected.chars < MAX_COLLECTED_CHARS && !c.signal?.aborted; i++) {
    pos = await step(c, c.way.step);
    await sleep(left(c, STEP_PAUSE_MS), c.signal);
    live = await readText(c, left(c), live);
    collected = c.way.merge(collected, live);
  }
  return { collected, live };
}

/** Lets the network settle, for no longer than the time left. Not started at all when none is left. */
async function settle(c: Ctx): Promise<void> {
  const ms = left(c, SETTLE_MAX_MS);
  if (ms > 0) await within(c.b.settle(ms), ms, c.signal);
}

export async function loadAll(b: BrowserController, args: LoadAllArgs, signal?: AbortSignal, sites?: SitePolicy): Promise<LoadAllRun> {
  const started = Date.now();
  const maxMs = args.maxSeconds * 1000;
  const way = WAYS[args.direction];
  // By default the user's view does not jump: loading starts where the page is scrolled.
  const first = await b.scrollStep(args.fromTop ? 'top' : 'none');
  const c: Ctx = { b, mark: { url: first.url, token: first.token }, deadline: started + maxMs, way, signal, sites };
  if (args.fromTop) await sleep(left(c, STEP_PAUSE_MS), signal);
  const textBefore = await readText(c, left(c), '');
  let live = textBefore;
  let collected = way.merge(emptyCollected(), textBefore);
  let maxHeight = first.height;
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
      ({ collected, live } = await scrollToEnd(c, { collected, live }, stable > 0));
      await settle(c);
      const after = await step(c, 'none');
      live = await readText(c, left(c), live);
      collected = way.merge(collected, live);
      rounds++;
      scroller = after.scroller;
      height = after.height;
      // A round the time limit cut short says nothing about whether the page is done.
      if (left(c) === 0 && !signal?.aborted) {
        reason = 'time limit';
        break;
      }
      // A smaller height is not growth, and growing back to an earlier height is not either.
      const grew = after.height > maxHeight || collected.chars > chars;
      stable = grew ? 0 : stable + 1;
      maxHeight = Math.max(maxHeight, after.height);
      chars = collected.chars;
    }
    return await finish(c, { args, first, textBefore, live, collected, rounds, reason: reason ?? 'end reached', scroller, height });
  } catch (e) {
    // A wait cut short by Stop looks like time running out: the signal tells them apart.
    if (e instanceof TimeUp) return finish(c, { args, first, textBefore, live, collected, rounds, reason: signal?.aborted ? 'stopped' : 'time limit', scroller, height });
    if (!(e instanceof Navigated)) throw e;
    // Text read after the navigation may belong to the next document: none of it is reported or kept.
    return { rounds, reason: 'page navigated', direction: args.direction, heightBefore: first.height, heightAfter: height, startTop: first.top, startRowsDropped: false, textBefore, textAfter: '', collected: emptyCollected(), mark: c.mark, scroller };
  }
}

interface Finish {
  args: LoadAllArgs;
  first: ScrollState;
  textBefore: string;
  live: string;
  collected: Collected;
  rounds: number;
  reason: StopReason;
  scroller: string;
  height: number;
}

/** Scrolls to the end it was heading for and reads the text a last time, both briefly bounded. */
async function finish(c: Ctx, f: Finish): Promise<LoadAllRun> {
  // A limit can stop it short of the end: the result promises the page is at the end it was heading for.
  const end = await step(c, c.way.end, STEP_GRACE_MS).catch((e: unknown) => {
    if (e instanceof TimeUp) return undefined;
    throw e;
  });
  const textAfter = await readText(c, END_READ_MS, f.live);
  return {
    rounds: f.rounds,
    reason: f.reason,
    direction: f.args.direction,
    heightBefore: f.first.height,
    heightAfter: end?.height ?? f.height,
    startTop: f.first.top,
    startRowsDropped: startRowsDropped(f.textBefore, textAfter),
    textBefore: f.textBefore,
    textAfter,
    collected: f.collected,
    mark: c.mark,
    scroller: f.scroller,
  };
}
