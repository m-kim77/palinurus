/**
 * The screenshot tool: the visible part of the page as always, or with overview / part / parts the
 * whole page as one scaled-down overview or as readable screen-height pieces.
 */
import { ShotRefused, type BrowserController } from '../browser/actions';
import { screenshotRequest } from '../browser/shot-plan';
import type { ToolOutput } from './tools';

export async function screenshotTool(b: BrowserController, args: Record<string, unknown>, secrets?: Iterable<string>): Promise<ToolOutput> {
  const req = screenshotRequest(args);
  if (req.kind === 'error') return { text: req.message, error: true };
  try {
    if (req.kind === 'viewport') return { text: 'Screenshot attached.', images: [await b.screenshot(secrets)] };
    const shots = await b.pageScreenshots(req, secrets);
    return { text: shots.text, images: shots.images.length ? shots.images : undefined, error: shots.error };
  } catch (e) {
    // Fail closed: no picture when secret and password fields could not be hidden first.
    if (e instanceof ShotRefused) return { text: e.message, error: true };
    throw e;
  }
}
