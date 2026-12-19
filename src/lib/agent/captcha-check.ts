/**
 * After an action or a navigation: is a CAPTCHA or bot check shown? Then the user (never the
 * model) is told, with a notice in the side panel that names the tab and offers "Go to tab"; the
 * tab is not brought to the front by itself. The call waits for the challenge to go away. For the
 * plain image-and-text kind the notice also shows the image and a field; that image and the user's
 * answer go only between the panel and the page: never to a model, the chat history, usage records or logs.
 */
import type { ActionClock } from '../browser/action-deadline';
import type { BrowserController } from '../browser/actions';
import { sleep } from '../timers';
import { captchaText, detectCaptcha, waitForCaptchaGone, type CaptchaFinding, type CaptchaProbe } from '../read/captcha';
import type { ToolContext } from './tools';

/** How often the page is looked at while waiting. */
export const CAPTCHA_POLL_MS = 1000;

/** What the side panel shows about a challenge. */
export interface CaptchaNotice {
  tabId: number;
  /** The tab's title: written by the page, so shown as the page's words. */
  tabTitle: string;
  /** The origin of the document the challenge is in, as the extension read it (not the page's say-so). */
  origin: string;
  /** The kind as people call it ("reCAPTCHA"). */
  label: string;
  /** The plain kind only: a picture of its image (a clipped screenshot), for the user's eyes only. */
  image?: string;
  /** The plain kind only: types what the user wrote into the page's field; false (nothing typed) when that document or field is gone or changed. */
  answer?: (text: string) => Promise<boolean>;
}

export interface CaptchaNoticeHandle {
  /** Settles when the user presses Skip. */
  skipped: Promise<void>;
  /** Takes the notice away. */
  close(): void;
}

interface Found {
  finding: CaptchaFinding;
  probe: CaptchaProbe;
}

async function probeCaptcha(b: BrowserController): Promise<Found | null> {
  if (typeof b.captchaProbe !== 'function') return null;
  const probe = await b.captchaProbe();
  const finding = detectCaptcha(probe);
  return finding ? { finding, probe } : null;
}

async function findCaptcha(b: BrowserController): Promise<CaptchaFinding | null> {
  return (await probeCaptcha(b))?.finding ?? null;
}

/** The document's origin; empty (the card says "unknown") for an opaque one, such as a data: or sandboxed page. */
function originOf(probe: CaptchaProbe): string {
  const opaque = (o: string | undefined) => !o || o === 'null';
  if (!opaque(probe.origin)) return probe.origin;
  try {
    const fromUrl = new URL(probe.url).origin;
    return opaque(fromUrl) ? '' : fromUrl;
  } catch {
    return '';
  }
}

/** A challenge is shown on the tab now (a probe that fails counts as none). */
export async function captchaShown(b: BrowserController): Promise<CaptchaFinding | null> {
  return findCaptcha(b).catch(() => null);
}

/**
 * `secrets`: this turn's own list (ToolContext.turnSecrets); without one the answer is not offered,
 * as it could not be hidden. The answer is bound to the document and field the challenge was found in.
 */
async function noticeFor(b: BrowserController, { finding: f, probe }: Found, secrets?: Set<string>): Promise<CaptchaNotice> {
  const tab = await b.tab().catch(() => undefined);
  const base: CaptchaNotice = { tabId: b.tabId, tabTitle: tab?.title || tab?.url || `#${b.tabId}`, origin: originOf(probe), label: f.label };
  const token = f.plainToken;
  const documentId = probe.documentId;
  if (f.kind !== 'plain' || !token || !documentId || !secrets) return base;
  const image = await b.captchaImage(token, documentId).catch(() => undefined);
  const answer = async (text: string): Promise<boolean> => {
    // Hidden from page text and results the model gets for the rest of the turn; kept with nothing else.
    secrets.add(text);
    return b.captchaAnswer(token, text, documentId).catch(() => false);
  };
  return { ...base, ...(image ? { image } : {}), answer };
}

/**
 * '' when no challenge is shown. Otherwise the line for the tool result, after waiting for the user
 * when someone can be asked (ctx.captchaNotice): until it is gone, Skip, ctx.captchaWaitMs or Stop.
 */
export async function checkCaptcha(ctx: ToolContext, clock?: ActionClock): Promise<string> {
  const b = ctx.browser;
  const found = await probeCaptcha(b).catch(() => null);
  if (!found || ctx.signal?.aborted) return '';
  if (!ctx.captchaNotice) return captchaText(found.finding, 'unattended');
  const notice = await noticeFor(b, found, ctx.turnSecrets);
  if (ctx.signal?.aborted) return '';
  const handle = ctx.captchaNotice(notice);
  const started = Date.now();
  try {
    const wait = () => waitForCaptchaGone(
      { probe: () => findCaptcha(b), sleep: (ms, signal) => sleep(ms, signal), now: () => Date.now() },
      { pollMs: ctx.captchaPollMs ?? CAPTCHA_POLL_MS, timeoutMs: ctx.captchaWaitMs, skipped: handle.skipped, signal: ctx.signal },
    );
    const outcome = await (clock ? clock.whilePaused(wait) : wait());
    return captchaText(found.finding, outcome, Date.now() - started);
  } finally {
    handle.close();
  }
}
