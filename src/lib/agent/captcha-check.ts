/**
 * After an action or a navigation: is a CAPTCHA or bot check shown? Then the user (never the
 * model) is told, with a notice in the side panel that names the tab and offers "Go to tab"; the
 * tab is not brought to the front by itself. The call waits for the challenge to go away. For the
 * plain image-and-text kind the notice also shows the image and a field; that image and the user's
 * answer go only between the panel and the page: never to a model, the chat history, usage records or logs.
 */
import type { BrowserController } from '../browser/actions';
import { sleep } from '../timers';
import { captchaText, detectCaptcha, waitForCaptchaGone, type CaptchaFinding } from '../read/captcha';
import type { ToolContext } from './tools';

/** How often the page is looked at while waiting. */
export const CAPTCHA_POLL_MS = 1000;

/** What the side panel shows about a challenge. */
export interface CaptchaNotice {
  tabId: number;
  tabTitle: string;
  /** The kind as people call it ("reCAPTCHA"). */
  label: string;
  /** The plain kind only: a picture of its image (a clipped screenshot), for the user's eyes only. */
  image?: string;
  /** The plain kind only: types what the user wrote into the page's field; false when the field is gone. */
  answer?: (text: string) => Promise<boolean>;
}

export interface CaptchaNoticeHandle {
  /** Settles when the user presses Skip. */
  skipped: Promise<void>;
  /** Takes the notice away. */
  close(): void;
}

async function findCaptcha(b: BrowserController): Promise<CaptchaFinding | null> {
  if (typeof b.captchaProbe !== 'function') return null;
  return detectCaptcha(await b.captchaProbe());
}

/** A challenge is shown on the tab now (a probe that fails counts as none). */
export async function captchaShown(b: BrowserController): Promise<CaptchaFinding | null> {
  return findCaptcha(b).catch(() => null);
}

/** `secrets`: this turn's own list (ToolContext.turnSecrets); without one the answer is not offered, as it could not be hidden. */
async function noticeFor(b: BrowserController, f: CaptchaFinding, secrets?: Set<string>): Promise<CaptchaNotice> {
  const tab = await b.tab().catch(() => undefined);
  const base: CaptchaNotice = { tabId: b.tabId, tabTitle: tab?.title || tab?.url || `#${b.tabId}`, label: f.label };
  if (f.kind !== 'plain' || f.plainIndex == null || !secrets) return base;
  const index = f.plainIndex;
  const image = await b.captchaImage(index).catch(() => undefined);
  const answer = (text: string): Promise<boolean> => {
    // Hidden from page text and results the model gets for the rest of the turn; kept with nothing else.
    secrets.add(text);
    return b.captchaAnswer(index, text).catch(() => false);
  };
  return { ...base, ...(image ? { image } : {}), answer };
}

/**
 * '' when no challenge is shown. Otherwise the line for the tool result, after waiting for the user
 * when someone can be asked (ctx.captchaNotice): until it is gone, Skip, ctx.captchaWaitMs or Stop.
 */
export async function checkCaptcha(ctx: ToolContext): Promise<string> {
  const b = ctx.browser;
  const found = await findCaptcha(b).catch(() => null);
  if (!found) return '';
  if (!ctx.captchaNotice) return captchaText(found, 'unattended');
  const handle = ctx.captchaNotice(await noticeFor(b, found, ctx.turnSecrets));
  const started = Date.now();
  try {
    const outcome = await waitForCaptchaGone(
      { probe: () => findCaptcha(b), sleep: (ms, signal) => sleep(ms, signal), now: () => Date.now() },
      { pollMs: ctx.captchaPollMs ?? CAPTCHA_POLL_MS, timeoutMs: ctx.captchaWaitMs, skipped: handle.skipped, signal: ctx.signal },
    );
    return captchaText(found, outcome, Date.now() - started);
  } finally {
    handle.close();
  }
}
