import { normalizeOrigin } from '../vault/store';
import { CommandTimeoutError, debuggerManager } from './debugger';
import { hideTopFixed, shotMetrics } from './injected-shot';
import { renderOverview } from './overview-render';
import { pageShots, type PageShots, type ShotPort } from './page-shots';
import type { ShotRequest } from './shot-plan';
import { formatSnapshot } from './format';
import {
  type ElementMeta,
  domSnapshot,
  fillSavedDirect,
  findElements,
  formSubmitLabel,
  fieldState,
  hasText,
  keepInTab,
  locateRef,
  maskDomSecrets,
  navTargetOf,
  readValue,
  refOriginInfo,
  restoreDomSecrets,
  scrollInfo,
  secretFieldNear,
  selectContents,
  selectOption,
  setFileInput,
  setInputValue,
  waitForDomQuiet,
  type ElementPoint,
  type PageSnapshot,
} from './injected';
import { sleep } from '../timers';
import { collectImages, documentMark, readToken, scrollStep, type ScrollMode, type ScrollState } from '../read/injected-read';
import { collectHtml } from '../read/injected-html';
import { captchaAnswer, captchaImageRect, captchaProbe } from '../read/injected-captcha';
import { captchaWithheld, type CaptchaProbe } from '../read/captcha';
import { frameTextReport } from '../read/injected-frames';
import { focusedPressTarget, frameAddress, pressTargets, type FocusReport, type PressRequest, type PressWhere } from './injected-press';
import { startBriefWatch, stopBriefWatch } from '../read/injected-brief';
import { BRIEF_SAFETY_MS, type BriefRaw } from '../read/brief';
import { stitchFrameTexts } from '../read/frames';
import { sliceChars } from '../read/text-range';
import { frameLeftOutReason, type FrameAnswer } from './shot-frames';
import { siteRefusal, type SitePolicy } from '../agent/sites';
import type { FieldMeta } from '../agent/fill-form';
import type { HtmlItem } from '../read/html-tree';
import type { RawImage } from '../read/images';
import type { IdentityAdapter } from '../identity/adapters';
import { identityFill, identityProbe, type IdentityFillPlan, type IdentityFillResult, type IdentityProbe } from '../identity/injected';
import { a11yAudit, collectLinks, type A11yReport, type PageLink } from './audit';
import { parseKeyCombo } from './keys';
import { networkLog } from './network';
import { DEFAULT_PAGE_DETAIL, snapshotOptions, type PageDetail, type SnapshotOptions } from '../read/detail';
import { shownSnapshot } from '../mask/snapshot';
import { hiddenItems } from './hidden-items';
import { pageSize } from './injected-page-size';
import { endPixelCheck, hidePixelSet, preparePixelCheck, probePixelValue } from './injected-pixels';
import { pixelVisibility, type PixelPorts } from './pixel-check';
import { decodePixels } from './pixel-decode';
import type { SummaryPort } from './hidden-summary';

/** What a snapshot is taken with: the page-side limits, plus how its credential-like values are masked. */
export interface SnapshotRequest extends SnapshotOptions {
  /** Sites the user opened up for raw requests: their hidden values are shown. */
  rawSites?: string[];
  /** Vault masking, applied to revealed values before they are cut. */
  mask?: (s: string) => string;
}
import { t } from '../i18n';
import { glide, scrollSteps, withIndicatorsHidden } from '../activity/activity';
import { CASE_CHECK_TIMEOUT, matchesCaseCheck, type CaseCheck } from '../agent/case-checks';

/** The refusal when hiding a control changes nothing a person can see. */
export const HIDDEN_ON_SCREEN = (ref: number) =>
  `Element [${ref}] is not visible to people on this page (hiding it does not change what the screen shows). Palinurus does not fill, check or click hidden elements; tell the user about it instead.`;

async function exec<A extends any[], R>(tabId: number, func: (...args: A) => R, args: A): Promise<R> {
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId }, func, args, world: 'ISOLATED' });
    return res?.result as R;
  } catch (e) {
    const msg = (e as Error).message || String(e);
    if (/cannot be scripted|cannot access|chrome:\/\/|extensions gallery/i.test(msg)) {
      throw new Error(t('이 페이지(chrome://, 웹스토어, PDF 뷰어 등)는 확장 프로그램이 읽거나 제어할 수 없습니다.', 'This page (chrome://, the Web Store, the PDF viewer, …) cannot be read or controlled by extensions.'));
    }
    throw new Error(msg);
  }
}

/**
 * Runs `func` in every frame of the tab and returns each frame's result. An identity form can sit
 * in an iframe of another site, which the top frame's script cannot reach; frames that cannot be
 * scripted are left out.
 */
async function execAllFrames<A extends unknown[], R>(tabId: number, func: (...args: A) => R, args: A): Promise<{ frameId: number; result: R }[]> {
  try {
    const results = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func, args, world: 'ISOLATED' });
    return results.filter((r) => r?.result != null).map((r) => ({ frameId: r.frameId, result: r.result as R }));
  } catch {
    // One frame that refuses scripts fails the whole call in some Chrome versions: the top frame alone still works.
    // Safe to repeat only because the callers' functions read the page and change nothing.
    const one = await exec(tabId, func, args);
    return one == null ? [] : [{ frameId: 0, result: one }];
  }
}

/** No picture was taken: secret and password fields could not be hidden first. */
export class ShotRefused extends Error {
  constructor(reason: string) {
    super(
      t(
        `스크린샷을 찍지 않았습니다: 비밀 값과 비밀번호 칸을 먼저 가리는 스크립트를 페이지에서 실행할 수 없었습니다 (${reason}). 페이지 텍스트를 대신 읽으세요.`,
        `Screenshot not taken: the script that hides secret values and password fields first could not run in the page (${reason}). Read the page text instead.`,
      ),
    );
  }
}

/** What a press on a ref lands on (see BrowserController.pressInfo). */
export interface PressInfo {
  kind?: 'field' | 'control' | 'other';
  coveredLabel?: string;
  coveredTo?: string;
  coveredFrame?: string;
}

/** The target tab is gone or can never be controlled; the run should stop instead of retrying. */
export class FatalPageError extends Error {}

export function isControllableUrl(url?: string) {
  if (!url) return false;
  return /^(https?|file):/i.test(url) && !/^https:\/\/chromewebstore\.google\.com/i.test(url) && !/^https:\/\/chrome\.google\.com\/webstore/i.test(url);
}

/**
 * The address the AI asked to open, with https:// added when it has no scheme. The address comes
 * from the model, which a page's text can steer, so only web pages are opened: never local files
 * (file:), scripts (javascript:, data:) or the browser's own pages (chrome:).
 */
export function webUrl(url: string): string {
  let target = url.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(target) && !/^(javascript|data|blob|about|file|view-source|chrome|chrome-extension):/i.test(target)) target = `https://${target}`;
  if (!/^https?:\/\//i.test(target)) throw new Error(`Only http and https pages can be opened, not "${url.trim().slice(0, 80)}".`);
  return target;
}

const FORMATS: Record<string, string> = {
  date: 'YYYY-MM-DD',
  time: 'HH:MM (24h)',
  'datetime-local': 'YYYY-MM-DDTHH:MM',
  month: 'YYYY-MM',
  week: 'YYYY-Www',
};

/** A drag shorter than this would press and let go at one point: a click. */
const MIN_DRAG_TRAVEL_PX = 4;
const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const IS_MAC = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform);
/** Editing shortcuts CDP only performs when the command is named (and on macOS they live on ⌘). */
const EDIT_COMMANDS: Record<string, string> = { a: 'selectAll', c: 'copy', v: 'paste', x: 'cut', z: 'undo', y: 'redo' };
/** Typed text counts as landed if the field contains it, ignoring formatting (e.g. phone dashes). */
function matches(value: string, typed: string) {
  return value.includes(typed) || norm(value).includes(norm(typed));
}

/** Executes browser actions on one tab. */
export class BrowserController {
  /** The element the last click/type/select/hover/upload targeted (for replayable step records). */
  lastTarget?: ElementMeta;
  /** The destination element of the last drag (when to_ref was given). */
  lastDropTarget?: ElementMeta;
  /**
   * Make links and forms that would open a new tab load in this tab instead. Off in a chat's
   * tabs, where the new tab opens and joins them (TabScope); on for a single-tab automation run.
   */
  keepNewTabs = true;

  constructor(
    public tabId: number,
    /** Aborting it cuts waits short so "stop" is immediate. */
    public signal?: AbortSignal,
  ) {}

  async tab() {
    try {
      return await chrome.tabs.get(this.tabId);
    } catch {
      throw new FatalPageError(t('대상 탭이 닫혔습니다. 탭을 다시 선택하고 새 대화를 시작하세요.', 'The target tab was closed. Pick a tab again and start a new chat.'));
    }
  }

  /**
   * The page as a snapshot at the given limits (standard by default). Credential-like values the full
   * level reads (hidden inputs, data-* hints) are hidden unless the page's site is in `rawSites`.
   */
  async snapshot(request: SnapshotRequest = snapshotOptions(DEFAULT_PAGE_DETAIL)): Promise<PageSnapshot> {
    const tab = await this.tab();
    if (!isControllableUrl(tab.url)) {
      throw new Error(t(`현재 탭(${tab.url || '빈 탭'})은 제어할 수 없는 페이지입니다. 일반 웹페이지(http/https)로 이동하세요.`, `The current tab (${tab.url || 'empty tab'}) cannot be controlled. Go to a normal web page (http/https).`));
    }
    const { rawSites, mask, ...opts } = request;
    const snap = await exec(this.tabId, domSnapshot, [opts]);
    // The user is told what a person cannot see on this page; the AI's work goes on (the address is the tab's own, not the page's claim).
    hiddenItems.publish(this.tabId, { url: tab.url ?? '', title: tab.title ?? '', items: snap.hiddenItems, more: snap.moreHiddenItems });
    // Every address in it (the page's, links', forms') is masked under its own site's policy.
    return shownSnapshot(snap, { rawSites: rawSites ?? [], mask });
  }

  /** The snapshot as text, at a detail level (standard by default); `mask` masks vault secrets before a revealed value is cut. */
  async snapshotText(detail: PageDetail = DEFAULT_PAGE_DETAIL, rawSites?: string[], mask?: (s: string) => string) {
    return formatSnapshot(await this.snapshot({ ...snapshotOptions(detail), rawSites, mask }));
  }

  async links(): Promise<{ origin: string; links: PageLink[] }> {
    return exec(this.tabId, collectLinks, []);
  }

  async accessibilityAudit(): Promise<A11yReport> {
    return exec(this.tabId, a11yAudit, []);
  }

  /**
   * The readable text of the page and of its frames, cross-origin ones included, each frame under a
   * line naming its origin (see stitchFrameTexts). A frame on a site the limit refuses is named only.
   * maxChars < 0: everything from offset on.
   */
  async fullText(offset = 0, maxChars = 12000, mask?: (s: string) => string, sites?: SitePolicy) {
    const reports = await execAllFrames(this.tabId, frameTextReport, []);
    const refusal = sites ? (url: string) => siteRefusal(url, sites) : undefined;
    const full = stitchFrameTexts(
      reports.map((r) => r.result),
      { mask, refusal },
    );
    // Whole characters only: `start` is where the text really begins (one back when `offset` fell inside one).
    const part = sliceChars(full, offset, maxChars < 0 ? full.length : offset + maxChars);
    return { text: part.text, total: full.length, start: part.start };
  }

  /** Scrolls the page's scroller (see scrollStep) and measures it. */
  async scrollStep(mode: ScrollMode, y = 0): Promise<ScrollState> {
    return exec(this.tabId, scrollStep, [mode, y]);
  }

  /** The mark load_all and list_images left in this document, or '' (a new document since). */
  async readToken(): Promise<string> {
    return (await exec(this.tabId, readToken, [])) ?? '';
  }

  /** A mark of the document the tab shows, set when `create` and missing; another value (or '') after a navigation. */
  async documentMark(create = true): Promise<string> {
    return (await exec(this.tabId, documentMark, [create])) ?? '';
  }

  async collectImages(minSize: number): Promise<{ token: string; url: string; images: RawImage[] }> {
    return exec(this.tabId, collectImages, [minSize]);
  }

  /** Starts noting text that appears and goes again while an action runs (see injected-brief.ts). */
  async startBrief(): Promise<void> {
    await exec(this.tabId, startBriefWatch, [BRIEF_SAFETY_MS]);
  }

  /** Ends the watch and returns what came and went; null when the document changed since it started. */
  async stopBrief(): Promise<BriefRaw[] | null> {
    return (await exec(this.tabId, stopBriefWatch, [])) ?? null;
  }

  /** The elements behind refs (or their n-th ancestors) as trees, read to `depth` levels; for get_html. */
  async collectHtml(refs: number[], up: number, depth: number): Promise<HtmlItem[]> {
    return (await exec(this.tabId, collectHtml, [refs, up, depth])) ?? [];
  }

  /**
   * Runs `fn` with the given secret values, and password fields shown as text, hidden in every frame's
   * DOM, and shows them again after. Fails closed: when the hiding script cannot run in every frame,
   * `fn` is not run and ShotRefused says why.
   */
  private async withSecretsHidden<T>(secrets: Iterable<string> | undefined, fn: () => Promise<T>): Promise<T> {
    const secretList = secrets ? [...secrets].filter((s) => s.length >= 3) : [];
    let results: chrome.scripting.InjectionResult<number>[];
    try {
      // Every frame: a form filled inside another site's frame is out of the top frame's reach.
      results = await chrome.scripting.executeScript({ target: { tabId: this.tabId, allFrames: true }, func: maskDomSecrets, args: [secretList], world: 'ISOLATED' });
    } catch (e) {
      throw new ShotRefused(e instanceof Error ? e.message : String(e));
    }
    if (!results.length || results.some((r) => typeof r?.result !== 'number')) throw new ShotRefused('a frame did not run it');
    const masked = results.reduce((sum, r) => sum + (r.result ?? 0), 0);
    try {
      await this.assertNoFrameLeftOut(results);
      return await fn();
    } finally {
      if (masked > 0) await execAllFrames(this.tabId, restoreDomSecrets, []).catch(() => {});
    }
  }

  /** Throws ShotRefused when a shown frame was left out of the hiding script (Chrome skips some frames without an error). */
  private async assertNoFrameLeftOut(hidden: readonly FrameAnswer<unknown>[]): Promise<void> {
    const reason = await frameLeftOutReason(this.tabId, hidden, (method, params) => debuggerManager.send(this.tabId, method, params)).catch((e: unknown) => {
      throw new ShotRefused(e instanceof Error ? e.message : String(e));
    });
    if (reason) throw new ShotRefused(reason);
  }

  /** Throws CaptchaWithheld while a CAPTCHA is shown, or when the page cannot be checked for one (see captcha.ts). */
  async assertPicturesAllowed(): Promise<void> {
    const probe = await exec(this.tabId, captchaProbe, []).catch(() => undefined);
    const withheld = captchaWithheld(probe ?? undefined);
    if (withheld) throw withheld;
  }

  /** A capture for a model: with secret values hidden, and never while a CAPTCHA is shown (looked for right before it). */
  private async pictureFor<T>(secrets: Iterable<string> | undefined, fn: () => Promise<T>): Promise<T> {
    return this.withSecretsHidden(secrets, async () => {
      await this.assertPicturesAllowed();
      // The AI's own border, chip and cursor are not part of the page.
      return withIndicatorsHidden(this.tabId, fn);
    });
  }

  async screenshot(secrets?: Iterable<string>): Promise<string> {
    return this.pictureFor(secrets, async () => {
      const res = await debuggerManager.send<{ data: string }>(this.tabId, 'Page.captureScreenshot', {
        format: 'jpeg',
        quality: 60,
        captureBeyondViewport: false,
      });
      return `data:image/jpeg;base64,${res.data}`;
    });
  }

  /**
   * screenshot's overview or screen-height parts (see page-shots.ts), with secret values hidden for
   * every piece as in screenshot(). Hidden again right before each capture: rows a page renders
   * while it is scrolled or laid out for the capture did not exist when an earlier piece was taken.
   * A CAPTCHA is looked for before each piece too.
   */
  async pageScreenshots(req: Extract<ShotRequest, { kind: 'overview' | 'parts' }>, secrets?: Iterable<string>): Promise<PageShots> {
    // Before the page is measured or scrolled for the pieces.
    await this.assertPicturesAllowed();
    const port: ShotPort = {
      measure: async () => {
        const state = await this.scrollStep('none');
        return { state, metrics: await exec(this.tabId, shotMetrics, []) };
      },
      capture: (clip, beyond) =>
        this.pictureFor(secrets, async () => (await debuggerManager.send<{ data: string }>(this.tabId, 'Page.captureScreenshot', { format: 'jpeg', quality: 60, clip, captureBeyondViewport: beyond })).data),
      scrollTo: (y) => this.scrollStep('to', y),
      hideTopFixed: async (hide) => void (await exec(this.tabId, hideTopFixed, [hide])),
      pause: (ms) => sleep(ms, this.signal),
      renderOverview: (pieces, size, placed) => renderOverview(pieces, size, placed),
    };
    return pageShots(port, req);
  }

  /**
   * What the hidden-fields picture takes from this tab: the document's size, and a PNG of each clip
   * in page coordinates. Taken as screenshot() is (secret values hidden, no CAPTCHA, the AI's own marks
   * out of the picture) and without moving the page. One clip that cannot be taken is left out of the
   * answer; a refusal to capture at all rejects.
   */
  summaryPort(secrets?: Iterable<string>): SummaryPort {
    return {
      pageSize: () => exec(this.tabId, pageSize, []),
      captureClips: (clips) =>
        this.pictureFor(secrets, async () => {
          const out: (string | undefined)[] = [];
          for (const clip of clips) {
            out.push(
              await debuggerManager
                .send<{ data: string }>(this.tabId, 'Page.captureScreenshot', { format: 'png', clip, captureBeyondViewport: true })
                .then((r) => r.data)
                .catch(() => undefined),
            );
          }
          return out;
        }),
    };
  }

  /**
   * The page's structure as CAPTCHA detection reads it (frames, site-key widgets, Cloudflare marks,
   * image-and-text fields), with the id of the document it was read from.
   */
  async captchaProbe(): Promise<CaptchaProbe> {
    try {
      const [res] = await chrome.scripting.executeScript({ target: { tabId: this.tabId }, func: captchaProbe, args: [], world: 'ISOLATED' });
      return { ...(res.result as CaptchaProbe), documentId: res.documentId };
    } catch {
      // The same words as any other script that cannot run here.
      return exec(this.tabId, captchaProbe, []);
    }
  }

  /** Runs `func` in that one document of the tab, or not at all (it navigated, or it is gone). */
  private async inDocument<A extends unknown[], R>(documentId: string | undefined, func: (...args: A) => R, args: A): Promise<R | undefined> {
    if (!documentId) return undefined;
    const [res] = await chrome.scripting.executeScript({ target: { tabId: this.tabId, documentIds: [documentId] }, func, args, world: 'ISOLATED' }).catch(() => []);
    return res?.result as R | undefined;
  }

  /** A picture of the plain CAPTCHA's image (the field `token` of document `documentId`), clipped from a screenshot. Shown to the user only. */
  async captchaImage(token: string, documentId: string | undefined): Promise<string | undefined> {
    const rect = await this.inDocument(documentId, captchaImageRect, [token]);
    if (!rect || rect.width < 1 || rect.height < 1) return undefined;
    const res = await withIndicatorsHidden(this.tabId, () =>
      debuggerManager.send<{ data: string }>(this.tabId, 'Page.captureScreenshot', { format: 'png', clip: { ...rect, scale: 1 }, captureBeyondViewport: false }),
    );
    return `data:image/png;base64,${res.data}`;
  }

  /**
   * Types the user's own answer into the plain CAPTCHA's field `token`, in document `documentId` only;
   * false, with nothing typed, when that document or element is gone or changed.
   */
  async captchaAnswer(token: string, text: string, documentId: string | undefined): Promise<boolean> {
    return (await this.inDocument(documentId, captchaAnswer, [token, text])) === true;
  }

  async refOriginInfo(ref: number) {
    const [res] = await chrome.scripting.executeScript({ target: { tabId: this.tabId }, func: refOriginInfo, args: [ref], world: 'ISOLATED' });
    return { ...res?.result, documentId: res?.documentId };
  }

  /** The identity form of this adapter, in whichever frame shows it; undefined when none does. */
  async identityProbe(adapter: IdentityAdapter): Promise<IdentityProbe | undefined> {
    const found = (await execAllFrames(this.tabId, identityProbe, [adapter])).find((p) => p.result.matched);
    if (!found) return undefined;
    if (found.frameId === 0) return { ...found.result, frameId: 0 };
    // The page around a framed form: the user is told who is showing them the form. A site that
    // frames its own form (홈택스 does) is not "another page": the form's site and the tab's are one.
    const around = normalizeOrigin((await this.tab().catch(() => undefined))?.url ?? '') || 'unknown page';
    return { ...found.result, frameId: found.frameId, embeddedIn: around === found.result.origin ? undefined : around };
  }

  /**
   * Fills the adapter's form in the one frame the probe found. Never every frame, and never twice:
   * the request button sends a push to the user's phone. The frame checks its own origin before acting.
   */
  async identityFill(adapter: IdentityAdapter, plan: IdentityFillPlan, frameId: number): Promise<IdentityFillResult> {
    const results = await chrome.scripting.executeScript({ target: { tabId: this.tabId, frameIds: [frameId] }, func: identityFill, args: [adapter, plan], world: 'ISOLATED' }).catch(() => []);
    // No result: the frame went away or the script failed partway. Not "no form", since fields may have been written.
    return results[0]?.result ?? { ok: false, error: 'The form could not be filled: the page changed or its frame closed while filling.' };
  }

  /** Atomically validates origin, overlay coverage and password-field requirement, then sets value directly on [ref]. */
  async fillSaved(ref: number, value: string, opts: { requirePassword: boolean; allowedOrigins: string[]; submit?: boolean; personal?: boolean; documentId?: string }): Promise<void> {
    await this.assertVisibleToPeople(ref, { scroll: true, personal: opts.personal, documentId: opts.documentId });
    const args = [ref, value, opts.requirePassword, opts.allowedOrigins, !!opts.personal] as const;
    const r = opts.personal
      ? await this.inDocument(opts.documentId, fillSavedDirect, [...args])
      : await exec(this.tabId, fillSavedDirect, [...args]);
    if (!r?.ok) throw new Error(r?.error ?? `ref ${ref} not found`);
    this.lastTarget = r.target;
    if (opts.submit) {
      this.signal?.throwIfAborted();
      if (this.keepNewTabs) {
        await exec(this.tabId, keepInTab, [ref]);
        this.signal?.throwIfAborted();
      }
      await sleep(50, this.signal);
      this.signal?.throwIfAborted();
      await this.pressKey('Enter');
    }
  }

  /**
   * Waits until the page has settled: not loading, network idle for a moment,
   * and the DOM no longer changing (SPAs render results after the response).
   */
  async settle(maxMs = 10000) {
    const start = Date.now();
    // Give a navigation the action may have started (form submit, link) a moment to begin and
    // let it finish before anything is injected into the page: a script injected into a
    // document that is being replaced has left the tab deaf to clicks and keys afterwards.
    await sleep(300, this.signal);
    while (Date.now() - start < maxMs && !this.signal?.aborted) {
      const tab = await this.tab().catch(() => null);
      if (!tab) return;
      if (tab.status !== 'loading') break;
      await sleep(100, this.signal);
    }
    // Watch the DOM alongside the network wait, instead of after it: on a quiet page both
    // finish together (~0.9s per action).
    let domQuietAt = 0;
    const domQuiet = exec(this.tabId, waitForDomQuiet, [400, 2500, 600]).then(
      () => (domQuietAt = Date.now()),
      () => (domQuietAt = Date.now()),
    );
    let idleSince = 0;
    let rechecked = false;
    while (Date.now() - start < maxMs && !this.signal?.aborted) {
      const tab = await this.tab().catch(() => null);
      if (!tab) return;
      const loading = tab.status === 'loading';
      if (!loading && networkLog.inflightCount(this.tabId) === 0) {
        if (!idleSince) idleSince = Date.now();
        if (Date.now() - idleSince >= 300) {
          // A navigation may start a little later (validation, debounce, fetch then redirect):
          // look once more before trusting the quiet moment.
          if (rechecked) break;
          rechecked = true;
          await sleep(250, this.signal);
          continue;
        }
      } else idleSince = 0;
      // Long-polling / streaming / beacon requests may never finish; don't wait on them forever.
      if (!loading && Date.now() - start > 3000) break;
      await sleep(100, this.signal);
    }
    if (this.signal?.aborted) return;
    const netIdleAt = Date.now();
    await Promise.race([domQuiet, sleep(3000, this.signal)]).catch(() => {});
    // The watch gave up (or the page navigated) before the network went quiet: late
    // responses may still be rendering, so look once more.
    if (!domQuietAt || domQuietAt < netIdleAt - 100) await exec(this.tabId, waitForDomQuiet, [300, 1500]).catch(() => {});
  }

  /**
   * Right before a value goes into, a box is ticked in or a press lands on a form control (or its
   * label): checks with real screen pixels that a person can see it (see visible-pixels.ts). Throws
   * when hiding it changes nothing on the screen; when nothing can be compared, the DOM rule stands.
   */
  private async assertVisibleToPeople(ref: number, opts: { onlyControls?: boolean; scroll?: boolean; documentId?: string; personal?: boolean } = {}): Promise<boolean> {
    let ran = false;
    const run = <A extends unknown[], R>(func: (...args: A) => R, args: A): Promise<R | undefined> => (opts.personal ? this.inDocument(opts.documentId, func, args) : exec(this.tabId, func, args));
    // The first capture can change the page's layout (the debugger's bar shrinks the viewport, and a centred page moves): take one
    // first and measure afterwards, or the region would be where the control was before it.
    const settle = async () => {
      await debuggerManager.send(this.tabId, 'Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 }, captureBeyondViewport: false }).catch(() => {});
      await sleep(100, this.signal);
    };
    const ports: PixelPorts = {
      prepare: async () => {
        const p = await run(preparePixelCheck, [ref, !!opts.onlyControls, !!opts.scroll]);
        ran = !!p?.applies;
        return p?.applies && p.region ? { region: p.region, mode: p.mode ?? 'hide', frame: !!p.frame, drawn: !!p.drawn, dots: !!p.dots, canary: p.canary } : null;
      },
      setHidden: async (hidden, scope = 'set') => (await run(hidePixelSet, [hidden, scope])) === true,
      setProbe: async (on) => (await run(probePixelValue, [on])) === true,
      finish: async () => void (await run(endPixelCheck, [])),
      capture: async (region) => {
        const shot = await debuggerManager.send<{ data: string }>(this.tabId, 'Page.captureScreenshot', { format: 'png', clip: { ...region, scale: 1 }, captureBeyondViewport: false });
        return decodePixels(shot.data, region.width);
      },
    };
    // Buttons and links are not looked at, and pay for no picture.
    const first = await run(preparePixelCheck, [ref, !!opts.onlyControls, !!opts.scroll]);
    if (!first?.applies) {
      await run(endPixelCheck, []);
      return false;
    }
    const verdict = await withIndicatorsHidden(this.tabId, async () => {
      await settle();
      return pixelVisibility(ports);
    });
    this.signal?.throwIfAborted();
    if (verdict === 'hidden') throw new Error(HIDDEN_ON_SCREEN(ref));
    // True when the page was looked at: the first capture may have moved it, and the point to press must be found again.
    return ran;
  }

  private async locate(ref: number, opts: { highlight?: boolean; scroll?: boolean } = {}, signal = this.signal): Promise<Required<Pick<ElementPoint, 'x' | 'y'>> & ElementPoint> {
    signal?.throwIfAborted();
    const p = await exec(this.tabId, locateRef, [ref, opts.highlight ?? true, opts.scroll ?? true, true]);
    if (!p?.ok) throw new Error(p?.error ?? `ref ${ref} not found`);
    this.lastTarget = p.target;
    if (opts.scroll !== false) await sleep(60, signal);
    return p as any;
  }

  /** What [ref] is (role, name, test id…) without scrolling, highlighting or acting on it. */
  async describe(ref: number): Promise<ElementMeta | undefined> {
    const p = await exec(this.tabId, locateRef, [ref, false]).catch(() => null);
    return p?.ok ? p.target : undefined;
  }

  /**
   * What a press on [ref] lands on: the kind of element, the name of what covers it (if anything), and
   * where a press on that cover goes (its address, or the frame of another site it is). Unknown when the page cannot be read.
   */
  async pressInfo(ref: number): Promise<PressInfo> {
    const p = await exec(this.tabId, locateRef, [ref, false]).catch(() => null);
    return p?.ok ? { kind: p.kind, coveredLabel: p.coveredLabel, coveredTo: p.coveredTo, coveredFrame: p.coveredFrame } : {};
  }

  /** Where Enter in [ref] would send its form, or where choosing an option of the select [ref] would go (see injected-press.ts). */
  async pressTargets(req: PressRequest): Promise<PressWhere> {
    return (await exec(this.tabId, pressTargets, [req])) ?? { found: false, frameUrl: '', to: [] };
  }

  /** What each frame says about the keyboard focus, and where Enter or Space on the focused element would go. */
  async focusedPress(key: 'enter' | 'space'): Promise<FocusReport[]> {
    return (await execAllFrames(this.tabId, focusedPressTarget, [key])).map((r) => r.result);
  }

  /** The address of every frame of the tab that can be scripted, by frame id (0: the tab's own document). */
  async frameUrls(): Promise<{ frameId: number; url: string }[]> {
    return (await execAllFrames(this.tabId, frameAddress, [])).map((r) => ({ frameId: r.frameId, url: r.result }));
  }

  /** The address a click on [ref] would open (link or submit button), for the site limit; '' when unknown. */
  async navTarget(ref: number): Promise<string> {
    return (await exec(this.tabId, navTargetOf, [ref]).catch(() => '')) ?? '';
  }

  /**
   * What submitting the form of [ref] (0: the focused element) would press, for the risky-action check.
   * focusedOnly (Space): only the focused button or link itself, never its form's submit button.
   */
  async submitLabel(ref: number, focusedOnly = false): Promise<string> {
    return (await exec(this.tabId, formSubmitLabel, [ref, focusedOnly]).catch(() => '')) ?? '';
  }

  /** Whether pressing [ref] (0: the focused element) would submit a password or payment field. Unknown counts as yes. */
  async secretFieldNear(ref: number): Promise<boolean> {
    return (await exec(this.tabId, secretFieldNear, [ref]).catch(() => true)) ?? true;
  }

  private async mouseClick(x: number, y: number, clickCount = 1, signal = this.signal) {
    await debuggerManager.send(this.tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, undefined, signal);
    signal?.throwIfAborted();
    await debuggerManager.send(this.tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount }, undefined, signal);
    // A press already sent must be released, even if Stop arrived during the press.
    await debuggerManager.send(this.tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount });
  }

  async pressKey(combo: string) {
    const parsed = parseKeyCombo(combo);
    const { spec } = parsed;
    let { modifiers } = parsed;
    let commands: string[] | undefined;
    const shortcut = modifiers & 7; // Alt, Ctrl and Meta, excluding Shift.
    const editing = shortcut === 2 || (IS_MAC && shortcut === 4);
    const key = spec.key.toLowerCase();
    const edit = editing ? (key === 'z' && modifiers & 8 ? 'redo' : EDIT_COMMANDS[key]) : undefined;
    if (edit) {
      commands = [edit];
      if (IS_MAC) modifiers = (modifiers & ~2) | 4; // Control+A means ⌘A here
    }
    const base = {
      key: spec.key,
      code: spec.code,
      windowsVirtualKeyCode: spec.keyCode,
      nativeVirtualKeyCode: spec.keyCode,
      modifiers,
      ...(commands ? { commands } : {}),
    };
    await debuggerManager.send(
      this.tabId,
      'Input.dispatchKeyEvent',
      {
        type: spec.text ? 'keyDown' : 'rawKeyDown',
        ...base,
        ...(spec.text ? { text: spec.text, unmodifiedText: spec.text } : {}),
      },
      undefined,
      this.signal,
    );
    await debuggerManager.send(this.tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  /**
   * Where [ref] is, after the AI's cursor glided there: found again once it arrives, so an element
   * that moved meanwhile (a carousel, a layout shift) is pressed where it is now.
   */
  private async locateWithGlide(ref: number, click: boolean, signal = this.signal) {
    signal?.throwIfAborted();
    const p = await this.locate(ref, {}, signal);
    signal?.throwIfAborted();
    const glided = await glide(this.tabId, p.x, p.y, click, signal);
    signal?.throwIfAborted();
    if (!glided) return p;
    const moved = await this.locate(ref, { highlight: false }, signal);
    signal?.throwIfAborted();
    return moved;
  }

  async click(ref: number, double = false, signal = this.signal): Promise<string> {
    signal?.throwIfAborted();
    let p = await this.locateWithGlide(ref, true, signal);
    signal?.throwIfAborted();
    if (await this.assertVisibleToPeople(ref, { onlyControls: true })) p = await this.locate(ref, { highlight: false }, signal);
    if (this.keepNewTabs) {
      await exec(this.tabId, keepInTab, [ref]);
      signal?.throwIfAborted();
    }
    await this.mouseClick(p.x, p.y, 1, signal);
    if (double) await this.mouseClick(p.x, p.y, 2, signal);
    return `Clicked [${ref}] <${p.tag}>${p.covered ? ` (note: point was covered by ${p.covered}; if nothing happened, close the overlay first)` : ''}`;
  }

  async type(ref: number, text: string, opts: { clear?: boolean; submit?: boolean } = {}): Promise<string> {
    this.signal?.throwIfAborted();
    let p = await this.locateWithGlide(ref, true, this.signal);
    this.signal?.throwIfAborted();
    // Typing starts with a click on the element: on a button or link that click would press it.
    if (p.kind === 'control') throw new Error(`[${ref}] is not a text field (it is <${p.tag}>): nothing was typed or clicked. Pick an input/textbox ref, or use click to press it.`);
    if (await this.assertVisibleToPeople(ref)) p = await this.locate(ref, { highlight: false }, this.signal);
    await this.mouseClick(p.x, p.y, 1, this.signal);
    await sleep(50, this.signal);
    this.signal?.throwIfAborted();
    if (opts.clear !== false) {
      await exec(this.tabId, selectContents, [ref]);
      this.signal?.throwIfAborted();
      if (!text) {
        await this.pressKey('Backspace');
        this.signal?.throwIfAborted();
      }
    }
    if (text) {
      await debuggerManager.send(this.tabId, 'Input.insertText', { text }, undefined, this.signal);
      this.signal?.throwIfAborted();
    }
    let note = '';
    if (text) {
      // Verify the text actually landed; some inputs (time/date/masked) ignore typed text.
      await sleep(80, this.signal);
      this.signal?.throwIfAborted();
      let v = await exec(this.tabId, readValue, [ref]);
      this.signal?.throwIfAborted();
      if (v && !matches(v.value, text) && /^(date|time|datetime-local|month|week|color|range|number)$/.test(v.type)) {
        await exec(this.tabId, setInputValue, [ref, text]);
        this.signal?.throwIfAborted();
        v = await exec(this.tabId, readValue, [ref]);
        this.signal?.throwIfAborted();
      }
      if (v && !v.editable) throw new Error(`[${ref}] is not a text field (it is <${v.type}>). Pick an input/textbox ref.`);
      if (v && !v.value.trim()) {
        throw new Error(
          `Typing into [${ref}] had no effect — the field is still empty.` +
            (/^(date|time|datetime-local|month|week)$/.test(v.type)
              ? ` It is a ${v.type} field; use the format ${FORMATS[v.type]}.`
              : ' Check that this is the right field.'),
        );
      }
      if (v && !v.secret && !matches(v.value, text)) note = ` (field now shows ${JSON.stringify(v.value.slice(0, 80))})`;
    }
    if (opts.submit) {
      if (this.keepNewTabs) {
        await exec(this.tabId, keepInTab, [ref]);
        this.signal?.throwIfAborted();
      }
      await sleep(50, this.signal);
      this.signal?.throwIfAborted();
      await this.pressKey('Enter');
    }
    return `Typed ${JSON.stringify(text.length > 60 ? text.slice(0, 60) + '…' : text)} into [${ref}]${note}${opts.submit ? ' and pressed Enter' : ''}`;
  }

  async hover(ref: number): Promise<string> {
    this.signal?.throwIfAborted();
    const p = await this.locateWithGlide(ref, false, this.signal);
    this.signal?.throwIfAborted();
    await debuggerManager.send(this.tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y }, undefined, this.signal);
    await sleep(300, this.signal);
    this.signal?.throwIfAborted();
    return `Hovered over [${ref}] <${p.tag}>`;
  }

  /** The kind of the element behind a ref and whether it is ticked (fill_form). */
  async fieldState(ref: number): Promise<FieldMeta> {
    return (await exec(this.tabId, fieldState, [ref])) ?? { found: false };
  }

  /** Polls until the page text contains `text`. Returns the seconds waited, or null on timeout. */
  async waitForText(text: string, maxMs: number): Promise<number | null> {
    const start = Date.now();
    for (;;) {
      const found = await exec(this.tabId, hasText, [text]).catch(() => false);
      if (found) return Math.round((Date.now() - start) / 100) / 10;
      if (Date.now() - start >= maxMs || this.signal?.aborted) return null;
      await sleep(500, this.signal);
    }
  }

  async checkCase(check: CaseCheck): Promise<boolean | undefined> {
    const deadline = Date.now() + CASE_CHECK_TIMEOUT;
    while (!this.signal?.aborted) {
      const matched = await exec(this.tabId, matchesCaseCheck, [check]);
      if (matched === 'selector') throw new Error(t('검증 값에 유효한 CSS 선택자를 사용하세요.', 'Use a valid CSS selector for Check value.'));
      if (matched) return true;
      if (Date.now() >= deadline) return false;
      await sleep(Math.min(200, deadline - Date.now()), this.signal);
    }
  }

  /** Chooses `file` in the file input [ref] (or the file input behind a styled upload button). */
  async setFile(ref: number, file: File): Promise<string> {
    await this.assertVisibleToPeople(ref, { scroll: true });
    const bytes = new Uint8Array(await file.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    const r = await exec(this.tabId, setFileInput, [ref, file.name, file.type || 'application/octet-stream', btoa(bin)]);
    if (!r.ok) throw new Error(r.error);
    this.lastTarget = r.target;
    return `Chose file "${file.name}" (${file.size} bytes) in [${ref}]${r.count && r.count > 1 ? ` (${r.count} files selected)` : ''}`;
  }

  /** The option actually chosen, for replay: the model may have named only part of it ("Korea" for "South Korea"). */
  lastSelected?: { value: string; label: string };

  async select(ref: number, option: string): Promise<string> {
    await this.assertVisibleToPeople(ref, { scroll: true });
    const r = await exec(this.tabId, selectOption, [ref, option]);
    if (!r.ok) throw new Error(r.error);
    this.lastTarget = r.target;
    this.lastSelected = { value: r.value ?? '', label: r.selected ?? '' };
    return `Selected "${r.selected}" in [${ref}]`;
  }

  async scroll(direction: 'up' | 'down' | 'left' | 'right', amount: number | undefined, ref?: number): Promise<string> {
    this.signal?.throwIfAborted();
    const info = await exec(this.tabId, scrollInfo, []);
    this.signal?.throwIfAborted();
    let { x, y } = info;
    if (ref) {
      const p = await exec(this.tabId, locateRef, [ref, false]);
      this.signal?.throwIfAborted();
      if (p?.ok) ({ x, y } = p as { x: number; y: number });
    }
    const px = amount ?? Math.round((direction === 'up' || direction === 'down' ? info.h : info.w) * 0.8);
    const deltaX = direction === 'left' ? -px : direction === 'right' ? px : 0;
    const deltaY = direction === 'up' ? -px : direction === 'down' ? px : 0;
    await this.wheel(x, y, deltaX, deltaY);
    await sleep(300, this.signal);
    this.signal?.throwIfAborted();
    return `Scrolled ${direction} ${px}px`;
  }

  /** One wheel turn of (deltaX, deltaY), or the same distance in a few smaller turns while the AI's motion is shown. */
  private async wheel(x: number, y: number, deltaX: number, deltaY: number) {
    const { steps, gapMs } = scrollSteps(this.tabId);
    let doneX = 0;
    let doneY = 0;
    for (let i = 1; i <= steps; i++) {
      this.signal?.throwIfAborted();
      const toX = Math.round((deltaX * i) / steps);
      const toY = Math.round((deltaY * i) / steps);
      await debuggerManager.send(this.tabId, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: toX - doneX, deltaY: toY - doneY }, undefined, this.signal);
      doneX = toX;
      doneY = toY;
      if (i < steps) {
        await sleep(gapMs, this.signal);
        this.signal?.throwIfAborted();
      }
    }
  }

  async navigate(url: string): Promise<string> {
    const target = webUrl(url);
    await chrome.tabs.update(this.tabId, { url: target });
    await this.waitForLoad();
    return `Navigated to ${target}`;
  }

  async back(): Promise<string> {
    await chrome.tabs.goBack(this.tabId);
    await this.waitForLoad();
    return 'Went back';
  }

  async forward(): Promise<string> {
    await chrome.tabs.goForward(this.tabId);
    await this.waitForLoad();
    return 'Went forward';
  }

  async reload(hard = false): Promise<string> {
    await chrome.tabs.reload(this.tabId, { bypassCache: hard });
    await this.waitForLoad();
    return hard ? 'Hard reloaded page' : 'Reloaded page';
  }

  async find(query: string, max = 20) {
    return exec(this.tabId, findElements, [query, Math.min(50, Math.max(1, max))]);
  }

  async drag(fromRef: number, opts: { toRef?: number; dx?: number; dy?: number }): Promise<string> {
    this.lastDropTarget = undefined;
    this.signal?.throwIfAborted();
    let from = await this.locateWithGlide(fromRef, false, this.signal);
    this.signal?.throwIfAborted();
    const fromTarget = from.target;
    let x2: number;
    let y2: number;
    let desc: string;
    if (opts.toRef != null) {
      // Read destination coordinates without scrolling first so fromRef stays at (from.x, from.y).
      let to = await this.locate(opts.toRef, { highlight: false, scroll: false }, this.signal);
      this.signal?.throwIfAborted();
      if (to.inView === false) {
        to = await this.locate(opts.toRef, { highlight: false, scroll: true }, this.signal);
        this.signal?.throwIfAborted();
        from = await this.locate(fromRef, { highlight: false, scroll: false }, this.signal);
        this.signal?.throwIfAborted();
      }
      // Pressing at a point off the screen hits nothing (or whatever is at the clamped point).
      if (from.inView === false) {
        throw new Error(`Cannot drag: [${fromRef}] is off the screen once [${opts.toRef}] is scrolled into view, so they do not fit on the screen together. Scroll so both are visible, or drag [${fromRef}] by dx/dy in shorter steps.`);
      }
      if (to.inView === false) throw new Error(`Cannot drag: [${opts.toRef}] is off the screen. Scroll it into view first, or drag [${fromRef}] by dx/dy.`);
      x2 = to.x;
      y2 = to.y;
      this.lastDropTarget = to.target;
      desc = `Dragged [${fromRef}] to [${opts.toRef}]`;
    } else {
      if (from.inView === false) throw new Error(`Cannot drag: [${fromRef}] is off the screen. Scroll it into view first.`);
      const dx = Math.round(opts.dx ?? 0);
      const dy = Math.round(opts.dy ?? 0);
      x2 = Math.round(from.x + dx);
      y2 = Math.round(from.y + dy);
      const vp = from.viewport;
      if (vp && (x2 < 0 || y2 < 0 || x2 > vp.w || y2 > vp.h)) {
        throw new Error(`Cannot drag: the end point (${x2}, ${y2}) is off the screen (viewport ${vp.w}×${vp.h}). Scroll first, or drag a shorter distance.`);
      }
      desc = `Dragged [${fromRef}] by (${dx}, ${dy})`;
    }
    this.lastTarget = fromTarget;
    const x1 = from.x;
    const y1 = from.y;
    // Pressing and letting go at (almost) the same point is a click, which the drag tool must not be.
    if (Math.hypot(x2 - x1, y2 - y1) < MIN_DRAG_TRAVEL_PX) {
      throw new Error(`Cannot drag: this drag would not move the pointer (under ${MIN_DRAG_TRAVEL_PX} px), which would only click [${fromRef}]. Use click for that, or drag farther.`);
    }
    const steps = 8;
    this.signal?.throwIfAborted();

    if (from.draggable) {
      let dragData: any = { items: [], dragOperationsMask: 1 };
      const unsub = debuggerManager.onEvent((tid, method, params) => {
        if (tid === this.tabId && method === 'Input.dragIntercepted' && params?.data) {
          dragData = params.data;
        }
      });
      try {
        await debuggerManager.send(this.tabId, 'Input.setInterceptDrags', { enabled: true }, undefined, this.signal).catch(() => {});
        this.signal?.throwIfAborted();
        await this.withButtonDown(x1, y1, x2, y2, async () => {
          // Small movement triggers HTML5 dragstart and Input.dragIntercepted.
          this.signal?.throwIfAborted();
          await debuggerManager.send(this.tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: x1 + Math.sign(x2 - x1 || 1) * 6, y: y1 + Math.sign(y2 - y1) * 6, buttons: 1 }, undefined, this.signal);
          await sleep(80, this.signal);
          this.signal?.throwIfAborted();
          await debuggerManager.send(this.tabId, 'Input.dispatchDragEvent', { type: 'dragEnter', x: x2, y: y2, data: dragData }, undefined, this.signal);
          await debuggerManager.send(this.tabId, 'Input.dispatchDragEvent', { type: 'dragOver', x: x2, y: y2, data: dragData }, undefined, this.signal);
          await debuggerManager.send(this.tabId, 'Input.dispatchDragEvent', { type: 'drop', x: x2, y: y2, data: dragData }, undefined, this.signal);
        });
      } finally {
        unsub();
        await debuggerManager.send(this.tabId, 'Input.setInterceptDrags', { enabled: false }).catch(() => {});
      }
    } else {
      await this.withButtonDown(x1, y1, x2, y2, async () => {
        for (let i = 1; i <= steps; i++) {
          this.signal?.throwIfAborted();
          const mx = Math.round(x1 + ((x2 - x1) * i) / steps);
          const my = Math.round(y1 + ((y2 - y1) * i) / steps);
          await debuggerManager.send(this.tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: mx, y: my, buttons: 1 }, undefined, this.signal);
          await sleep(25, this.signal);
          this.signal?.throwIfAborted();
        }
      });
    }
    return desc;
  }

  /**
   * Presses the left button at (x1, y1), runs `moves` and lets go at (x2, y2), also when a move
   * fails: a page left with the button held down treats every later click as part of a drag.
   */
  private async withButtonDown(x1: number, y1: number, x2: number, y2: number, moves: () => Promise<void>) {
    await debuggerManager.send(this.tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: x1, y: y1 }, undefined, this.signal);
    this.signal?.throwIfAborted();
    await debuggerManager.send(this.tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: x1, y: y1, button: 'left', clickCount: 1 }, undefined, this.signal);
    let moved = false;
    try {
      await moves();
      moved = true;
    } finally {
      const release = debuggerManager.send(this.tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: x2, y: y2, button: 'left', clickCount: 1 });
      // After a failed move, the move's error is the one to report.
      await (moved ? release : release.catch(() => {}));
    }
  }

  async evaluateJs(expression: string, maxChars = 4000, mask?: (s: string) => string, timeoutMs = 10_000): Promise<string> {
    const res = await debuggerManager
      .send<{
        result?: { type?: string; value?: unknown; description?: string; unserializableValue?: string };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      }>(
        this.tabId,
        'Runtime.evaluate',
        {
          expression,
          awaitPromise: true,
          returnByValue: true,
          timeout: 5000,
        },
        timeoutMs,
      )
      .catch((e: unknown) => {
        // Giving up the wait does not stop the page's async work: nothing may be assumed undone.
        if (!(e instanceof CommandTimeoutError)) throw e;
        const s = timeoutMs / 1000;
        throw new Error(
          t(
            `시간 초과: ${s}초 안에 결과가 오지 않았습니다. 스크립트가 페이지에서 아직 실행 중이거나 일부만 실행되었을 수 있으니, 아무 일도 없었다고 여기기 전에 페이지를 확인하세요.`,
            `Timed out after ${s} s waiting for the result. The script may still be running in the page, or may have partly run: check the page before assuming nothing happened.`,
          ),
        );
      });
    if (res.exceptionDetails) {
      const rawMsg = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Evaluation threw an exception';
      const msg = mask ? mask(rawMsg) : rawMsg;
      throw new Error(msg.slice(0, maxChars));
    }
    const r = res.result;
    let out: string;
    if (!r || r.type === 'undefined') out = 'undefined';
    else if (r.unserializableValue) out = r.unserializableValue;
    else if (r.value !== undefined) out = typeof r.value === 'string' ? r.value : JSON.stringify(r.value, null, 2);
    else out = r.description ?? r.type ?? '';
    if (mask) out = mask(out);
    return out.length > maxChars ? `${out.slice(0, maxChars)}\n…(truncated, ${out.length} chars total)` : out;
  }

  private async waitForLoad(maxMs = 15000) {
    const start = Date.now();
    // tabs.update/goBack resolve before the navigation starts, so the previous page's
    // "complete" must not end the wait: see the load begin (or give it 2 s) first.
    let started = false;
    while (Date.now() - start < 2000 && !this.signal?.aborted) {
      const t = await this.tab();
      if (t.status === 'loading') {
        started = true;
        break;
      }
      await sleep(50, this.signal);
    }
    if (!started) await sleep(300, this.signal);
    while (Date.now() - start < maxMs && !this.signal?.aborted) {
      const t = await this.tab();
      if (t.status === 'complete') return;
      await sleep(100, this.signal);
    }
  }
}
