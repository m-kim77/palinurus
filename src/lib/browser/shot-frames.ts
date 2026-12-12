/**
 * Before a screenshot: the shown frames the secret-hiding script did not run in. Chrome leaves some
 * frames out of an injection without an error (a frame of a site the user withheld the extension's
 * access to, a frame still loading); what such a frame shows cannot be hidden, so one shown at a
 * size that could hold a field stops the screenshot.
 */
import { originLabel } from '../read/frames';
import type { FrameLayout } from './injected-shot-frames';

/** A frame smaller than this either way cannot show a readable field (kept in step with injected-shot-frames.ts). */
export const MIN_FIELD_PX = 10;

interface CdpFrameNode {
  frame: { url: string; unreachableUrl?: string };
  childFrames?: CdpFrameNode[];
}

/** A DevTools-protocol command for the tab. */
export type CdpSend = (method: string, params?: object) => Promise<unknown>;

const key = (path: readonly number[]) => path.join('.');

/**
 * The origins of the shown frames no layout came from: each frame that ran the script names the
 * shown frames below it, and one with no layout of its own was left out. `failedLoads`: addresses
 * Chrome showed its own error page for (a refused or failed load), which hold no field of the site.
 * Throws when a frame's place among the frames could not be told.
 */
export function framesLeftOut(layouts: readonly FrameLayout[], failedLoads: ReadonlySet<string> = new Set()): string[] {
  const placed = layouts.flatMap((l) => (Array.isArray(l?.path) && Array.isArray(l.shown) ? [{ path: l.path, shown: l.shown }] : []));
  if (placed.length < layouts.length) throw new Error("a frame's place among the page's frames could not be told");
  const ran = new Set(placed.map((l) => key(l.path)));
  return placed.flatMap((l) =>
    l.shown.filter((c) => !ran.has(key([...l.path, c.index])) && !failedLoads.has(c.src)).map((c) => (c.src ? originLabel(c.src) : 'an unknown address')),
  );
}

function errorPages(node: CdpFrameNode): string[] {
  const own = node.frame.url.startsWith('chrome-error:') && node.frame.unreachableUrl ? [node.frame.unreachableUrl] : [];
  return [...own, ...(node.childFrames ?? []).flatMap(errorPages)];
}

/** The addresses Chrome shows its error page for in the tab's frames; none when they cannot be listed. */
export async function failedFrameLoads(send: CdpSend): Promise<Set<string>> {
  const tree = (await send('Page.getFrameTree').catch(() => undefined)) as { frameTree?: CdpFrameNode } | undefined;
  return new Set(tree?.frameTree?.frame ? errorPages(tree.frameTree) : []);
}
