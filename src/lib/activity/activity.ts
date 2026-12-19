/**
 * Who is working in which tab, with which tool, right now: the side panel's chat and each MCP
 * client report every tool call here. The page gets a border, a chip and the AI's cursor (see
 * overlay-page.ts), the side panel lists the work, and the tab group's title follows it.
 * Automation runs report nothing: they show no indicators and keep their speed.
 */
import { t } from '../i18n';
import { sleep } from '../timers';
import { activityVerb, type Brand } from './brand';
import { cancelGlide, clearOverlay, glideCursor, paintOverlay, setOverlayHidden } from './overlay-page';

export type MotionSpeed = 'normal' | 'fast';

export interface ActivityOptions {
  /** Border and chip in the page. */
  border: boolean;
  /** The AI's cursor glides to what it clicks. */
  cursor: boolean;
  /** Scrolling in small steps instead of one jump. */
  smoothScroll: boolean;
  speed: MotionSpeed;
}

export const DEFAULT_ACTIVITY_OPTIONS: ActivityOptions = { border: true, cursor: true, smoothScroll: true, speed: 'normal' };

export interface ActivityEntry {
  id: string;
  source: 'chat' | 'mcp';
  /** "Sonnet 5.5", "Claude Code". */
  who: string;
  brand: Brand;
  tabId: number;
  tool: string;
  verb: string;
  /** Stops the work (the chat); absent: it cannot be stopped from here. */
  stop?: () => void;
  /** The MCP lane doing the work, for its tab group's title. */
  lane?: string;
}

const GLIDE_MS: Record<MotionSpeed, number> = { normal: 320, fast: 140 };
const SCROLL_STEPS: Record<MotionSpeed, { steps: number; gapMs: number }> = { normal: { steps: 6, gapMs: 35 }, fast: { steps: 3, gapMs: 25 } };

let options: ActivityOptions = DEFAULT_ACTIVITY_OPTIONS;
const entries = new Map<string, ActivityEntry>();
/** Tabs with indicators drawn, and whose. */
const painted = new Map<number, string>();
const listeners = new Set<() => void>();
let uid = 0;

export function setActivityOptions(next: ActivityOptions): void {
  options = next;
}

export function activityOptions(): ActivityOptions {
  return options;
}

export function activityEntries(): ActivityEntry[] {
  return [...entries.values()];
}

export function onActivityChange(f: () => void): () => void {
  listeners.add(f);
  return () => listeners.delete(f);
}

function changed() {
  for (const f of listeners) f();
}

const inPage = async <A extends unknown[], R>(tabId: number, func: (...args: A) => R, args: A): Promise<R | undefined> => {
  const [res] = await Promise.resolve()
    .then(() => chrome.scripting?.executeScript({ target: { tabId }, func, args, world: 'ISOLATED' }))
    .catch(() => []);
  return res?.result as R | undefined;
};

/** How long a tool call waits for its indicators: a page still loading must not hold the call up. */
const PAINT_WAIT_MS = 400;

/** `p`, or undefined once `ms` passed or `signal` aborted. */
const within = <T>(p: Promise<T>, ms: number, signal?: AbortSignal): Promise<T | undefined> => {
  if (signal?.aborted) return Promise.resolve(undefined);
  return Promise.race([
    p,
    new Promise<undefined>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve(undefined);
      };
      const timer = setTimeout(done, ms);
      signal?.addEventListener('abort', done);
    }),
  ]);
};

/** Tabs whose indicators this panel drew, for the background worker to clear when the panel goes away. */
export function paintedTabs(): number[] {
  return [...painted.keys()];
}

/** Moves the AI's cursor to (x, y) before a press there, and waits until it arrives; false when it did not move (off, nothing drawn, or stopped). */
export async function glide(tabId: number, x: number, y: number, click: boolean, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted || !options.cursor || !painted.has(tabId)) return false;
  const ms = GLIDE_MS[options.speed];
  const started = await within(inPage(tabId, glideCursor, [Math.round(x), Math.round(y), ms, click]), PAINT_WAIT_MS, signal);
  if (!started || signal?.aborted) {
    if (signal?.aborted && click) void inPage(tabId, cancelGlide, []);
    return false;
  }
  await sleep(ms, signal);
  if (signal?.aborted) {
    if (click) void inPage(tabId, cancelGlide, []);
    return false;
  }
  return true;
}

/** How a scroll of `px` is split: one jump, or several steps with a gap between them. */
export function scrollSteps(tabId: number): { steps: number; gapMs: number } {
  return options.smoothScroll && painted.has(tabId) ? SCROLL_STEPS[options.speed] : { steps: 1, gapMs: 0 };
}

/** Runs `fn` (a capture) with the indicators hidden, so no picture shows them. */
export async function withIndicatorsHidden<T>(tabId: number, fn: () => Promise<T>): Promise<T> {
  const hid = await inPage(tabId, setOverlayHidden, [true]);
  try {
    return await fn();
  } finally {
    if (hid) await inPage(tabId, setOverlayHidden, [false]);
  }
}

async function unpaint(tabId: number, owner: string) {
  if (painted.get(tabId) !== owner) return;
  painted.delete(tabId);
  changed();
  await inPage(tabId, clearOverlay, []);
}

/** One worker's reports: the chat of a side panel, or one MCP client. */
export class ActivityReporter {
  readonly id = `activity-${++uid}`;
  private tabId?: number;
  /** Goes up when the work ends or moves on: a paint that lands after that is taken off again. */
  private gen = 0;

  constructor(
    private source: 'chat' | 'mcp',
    private who: string,
    private brand: Brand,
    private stop?: () => void,
    private lane?: string,
  ) {}

  /** A tool call is starting in `tabId`: the indicators move there (with an arrival flash) and say what it does. */
  async step(tool: string, tabId: number): Promise<void> {
    const arrived = this.tabId !== tabId;
    if (arrived && this.tabId != null) await unpaint(this.tabId, this.id);
    this.tabId = tabId;
    const gen = ++this.gen;
    const verb = activityVerb(tool);
    // Last in the map: the newest work is the one the tab group's title shows.
    entries.delete(this.id);
    entries.set(this.id, { id: this.id, source: this.source, who: this.who, brand: this.brand, tabId, tool, verb, stop: this.stop, lane: this.lane });
    changed();
    // Everything switched off during the work: what is drawn goes away.
    if (!options.border && !options.cursor && !options.smoothScroll) return unpaint(tabId, this.id);
    const painting = inPage(tabId, paintOverlay, [
      {
        color: this.brand.color,
        text: `${this.who} · ${verb}`,
        arrive: arrived && options.border ? t(`${this.who}가 이 탭에서 작업을 시작했어요`, `${this.who} started working in this tab`) : null,
        border: options.border,
        who: this.who,
      },
    ]).then(async (ok) => {
      if (!ok) return;
      // Stopped (or moved to another tab) while this paint was on its way: take it off again.
      if (gen !== this.gen || this.tabId !== tabId) return void (await inPage(tabId, clearOverlay, []));
      // A paint that failed leaves the earlier record: an overlay that may still be there is hidden for captures.
      if (painted.get(tabId) !== this.id) {
        painted.set(tabId, this.id);
        changed();
      }
    });
    await within(painting, PAINT_WAIT_MS);
  }

  /** The work ended (the chat's run, or an MCP client gone quiet): indicators and entry go away. */
  async end(): Promise<void> {
    const tabId = this.tabId;
    this.tabId = undefined;
    this.gen++;
    if (entries.delete(this.id)) changed();
    if (tabId != null) await unpaint(tabId, this.id);
  }
}
