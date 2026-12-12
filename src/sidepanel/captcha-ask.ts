/**
 * The CAPTCHA notice, as chat and MCP calls show it: the same pending-card plumbing as the risky-click
 * question (a state the panel renders, cleared when done), with Skip in place of Allow / Deny.
 * The plain kind's image and the user's answer stay in this state and the page: never in a tool result.
 */
import type { CaptchaNotice, CaptchaNoticeHandle } from '../lib/agent/captcha-check';

export interface CaptchaPending extends CaptchaNotice {
  /** MCP: the client whose call hit the challenge. */
  client?: string;
  skip: () => void;
}

/** Shows the notice through `show` and hands the tool layer its handle; `notify` draws the user's eye (MCP) and returns how to stop. */
export function captchaAsker(show: (p: CaptchaPending | null) => void, client?: string, notify?: (n: CaptchaNotice) => () => void): (n: CaptchaNotice) => CaptchaNoticeHandle {
  return (notice) => {
    let skip = () => {};
    const skipped = new Promise<void>((resolve) => (skip = resolve));
    const stopNotice = notify?.(notice) ?? (() => {});
    show({ ...notice, ...(client ? { client } : {}), skip });
    return {
      skipped,
      close: () => {
        show(null);
        stopNotice();
      },
    };
  };
}

/** "Go to tab": the user asked for it, so the tab and its window come to the front. */
export async function goToTab(tabId: number): Promise<void> {
  const tab = await chrome.tabs.update(tabId, { active: true }).catch(() => undefined);
  if (tab?.windowId != null) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
}
