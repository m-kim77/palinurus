import { isControllableUrl, type BrowserController } from '../browser/actions';
import type { SnapshotMemo } from '../browser/delta';

export interface Attachment {
  name: string;
  size: number;
  text?: string;
  image?: string;
}

export const hasKorean = (s: string) => /[가-힣]/.test(s);

/**
 * The user turn sent to the model: current page (and screenshot for vision
 * models) and attachments first, the request last — small models follow the
 * most recent text best.
 */
export async function buildUserTurn(opts: {
  browser: BrowserController;
  tabUrl?: string;
  attachPage: boolean;
  vision: boolean;
  attachments: Attachment[];
  text: string;
  /** Records the attached snapshot as the one later tool results diff against. */
  memo?: SnapshotMemo;
}): Promise<{ content: string; images: string[] }> {
  const parts: string[] = [];
  const images: string[] = [];
  if (opts.attachPage) {
    if (isControllableUrl(opts.tabUrl)) {
      try {
        const snap = await opts.browser.snapshotText();
        parts.push(`Current page:\n${snap}`);
        if (opts.memo) {
          opts.memo.tabId = opts.browser.tabId;
          opts.memo.text = snap;
        }
        if (opts.vision) images.push(await opts.browser.screenshot());
      } catch (e) {
        parts.push(`(Could not read the current page: ${(e as Error).message})`);
      }
    } else {
      parts.push(`(The current tab is ${opts.tabUrl || 'empty'}, which cannot be controlled. Use navigate to open a website.)`);
    }
  }
  for (const a of opts.attachments) {
    if (a.text != null) parts.push(`<file name="${a.name}">\n${a.text}\n</file>`);
    if (a.image) {
      if (opts.vision) images.push(a.image);
      else parts.push(`(Attached image "${a.name}" omitted: the selected model has no vision enabled.)`);
    }
  }
  parts.push(`User request: ${opts.text}${hasKorean(opts.text) ? '\n(Answer in Korean.)' : ''}`);
  return { content: parts.join('\n\n'), images };
}
