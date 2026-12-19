/**
 * The screenshot tool: the visible part of the page as always, or with overview / part / parts the
 * whole page as one scaled-down overview or as readable screen-height pieces.
 */
import { ShotRefused, type BrowserController } from '../browser/actions';
import { screenshotRequest } from '../browser/shot-plan';
import { saveCapture, validateCaptureName } from '../files/captures';
import { formatSize } from '../files/store';
import { CaptchaWithheld } from '../read/captcha';
import type { ToolOutput } from './tools';

/** A picture of the page that is not given: why, in words for the model (see pageShot). */
export const isWithheld = (e: unknown): e is Error => e instanceof ShotRefused || e instanceof CaptchaWithheld;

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

export async function screenshotTool(
  b: BrowserController,
  args: Record<string, unknown>,
  secrets?: Iterable<string>,
  clientId?: string,
  signal?: AbortSignal,
): Promise<ToolOutput> {
  const req = screenshotRequest(args);
  if (req.kind === 'error') return { text: req.message, error: true };
  const hasSaveAs = args.save_as !== undefined && args.save_as !== null;
  if (hasSaveAs) {
    const check = validateCaptureName(args.save_as);
    if (!check.ok) return { text: check.error, error: true };
    if (req.kind === 'parts' && req.parts.length > 1) {
      return { text: 'save_as saves one image at a time; capture the viewport, overview, or a single part.', error: true };
    }
  }
  try {
    let out: ToolOutput;
    if (req.kind === 'viewport') {
      out = { text: 'Screenshot attached.', images: [await b.screenshot(secrets)] };
    } else {
      const shots = await b.pageScreenshots(req, secrets);
      out = { text: shots.text, images: shots.images.length ? shots.images : undefined, error: shots.error };
    }
    if (signal?.aborted) return { text: 'Screenshot cancelled.', aborted: true };
    if (hasSaveAs && !out.error) {
      if (out.images?.length !== 1) {
        return {
          ...out,
          text: `${out.text} Could not save "${String(args.save_as)}": expected 1 screenshot image, got ${out.images?.length ?? 0}.`,
          error: true,
        };
      }
      const saved = await saveCapture(clientId, args.save_as, out.images[0]);
      if (!saved.ok) return { text: saved.error, error: true };
      out = {
        ...out,
        text: `${out.text} Saved to ${saved.path} (${formatSize(saved.size)}). Use upload_file with path "${saved.path}" to attach it.`,
      };
    }
    return out;
  } catch (e) {
    // Fail closed: no picture when secret and password fields could not be hidden first, or while a CAPTCHA is shown.
    if (isWithheld(e)) return { text: e.message, error: true };
    throw e;
  }
}
