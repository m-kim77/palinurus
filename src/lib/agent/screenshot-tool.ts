/**
 * The screenshot tool: the visible part of the page as always, or with overview / part / parts the
 * whole page as one scaled-down overview or as readable screen-height pieces.
 */
import { ShotRefused, type BrowserController } from '../browser/actions';
import { screenshotRequest } from '../browser/shot-plan';
import { CaptchaWithheld } from '../read/captcha';
import type { ToolOutput } from './tools';

/** A picture of the page that is not given: why, in words for the model (see pageShot). */
const isWithheld = (e: unknown): e is Error => e instanceof ShotRefused || e instanceof CaptchaWithheld;

/**
 * The picture that goes with a page read or an action, or the reason none is given (a CAPTCHA is
 * waiting for the user, or secret fields could not be hidden). Other failures give no picture and no note.
 */
export async function pageShot(b: BrowserController, secrets?: Iterable<string>): Promise<{ image?: string; note?: string }> {
  try {
    return { image: await b.screenshot(secrets) };
  } catch (e) {
    return isWithheld(e) ? { note: e.message } : {};
  }
}

export async function screenshotTool(b: BrowserController, args: Record<string, unknown>, secrets?: Iterable<string>): Promise<ToolOutput> {
  const req = screenshotRequest(args);
  if (req.kind === 'error') return { text: req.message, error: true };
  try {
    if (req.kind === 'viewport') return { text: 'Screenshot attached.', images: [await b.screenshot(secrets)] };
    const shots = await b.pageScreenshots(req, secrets);
    return { text: shots.text, images: shots.images.length ? shots.images : undefined, error: shots.error };
  } catch (e) {
    // Fail closed: no picture when secret and password fields could not be hidden first, or while a CAPTCHA is shown.
    if (isWithheld(e)) return { text: e.message, error: true };
    throw e;
  }
}
