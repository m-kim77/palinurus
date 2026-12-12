/**
 * Before a screenshot: the shown frames the secret-hiding script did not run in. Chrome leaves some
 * frames out of an injection without an error (a frame of a site the user withheld the extension's
 * access to, a frame still loading); what such a frame shows cannot be hidden, so one shown at a
 * size that could hold a field stops the screenshot.
 */
import { t } from '../i18n';
import { originLabel } from '../read/frames';
import { frameLayout, type FrameLayout } from './injected-shot-frames';

/** A frame smaller than this either way cannot show a readable field (kept in step with injected-shot-frames.ts). */
export const MIN_FIELD_PX = 10;

interface CdpFrameNode {
  frame: { url: string; unreachableUrl?: string };
  childFrames?: CdpFrameNode[];
}

/** A DevTools-protocol command for the tab. */
export type CdpSend = (method: string, params?: object) => Promise<unknown>;

/** One frame's answer to an injected script. */
export interface FrameAnswer<T> {
  frameId: number;
  documentId?: string;
  result?: T;
}

const documentOf = (a: FrameAnswer<unknown>) => a.documentId ?? `frame ${a.frameId}`;

/**
 * The layouts of the documents the hiding script ran in. A frame that loaded, or moved on to another
 * document, after it ran answers the layout script too, but its fields were not hidden: its layout is
 * left out, so the frame counts as not run. Null when the top page is not among them (it changed).
 */
export function layoutsOfHidden(hidden: readonly FrameAnswer<unknown>[], answers: readonly (FrameAnswer<FrameLayout> | undefined)[]): FrameLayout[] | null {
  const ran = new Set(hidden.map(documentOf));
  const kept = answers.filter((a): a is FrameAnswer<FrameLayout> => !!a && ran.has(documentOf(a)));
  if (!kept.some((a) => a.frameId === 0)) return null;
  return kept.map((a) => a.result ?? { path: null, shown: [] });
}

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

/**
 * Why the hiding script cannot be relied on for a screenshot now, or undefined: a frame shown on the
 * page that it did not run in (`hidden`: its answers), or a top page that changed after it ran.
 * Throws when the frames cannot be told apart.
 */
export async function frameLeftOutReason(tabId: number, hidden: readonly FrameAnswer<unknown>[], send: CdpSend): Promise<string | undefined> {
  const answers = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: frameLayout, world: 'ISOLATED' });
  const layouts = layoutsOfHidden(hidden, answers);
  if (!layouts) return t('그사이 페이지가 바뀌었습니다', 'the page changed meanwhile');
  const leftOut = framesLeftOut(layouts, await failedFrameLoads(send));
  if (!leftOut.length) return undefined;
  const from = [...new Set(leftOut)].join(', ');
  return t(`페이지에 보이는 프레임(${from})에서 실행할 수 없습니다`, `it cannot run in a frame shown on the page (from ${from})`);
}
