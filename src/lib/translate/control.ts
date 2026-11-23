// Starting the translation content script in a tab and sending it commands;
// used by the side panel, the right-click menu and the keyboard shortcut.
import { CMD, type Command, type CommandMessage, type TranslateStatus } from './protocol';

export const CONTENT_SCRIPT = 'translate.js';

/** Injects the content script into every frame of the tab (it ignores a second injection). */
export async function ensureTranslator(tabId: number): Promise<void> {
  try {
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: [CONTENT_SCRIPT] });
  } catch {
    // Some frame refused (e.g. a chrome-extension:// frame); the top frame is what matters.
    await chrome.scripting.executeScript({ target: { tabId }, files: [CONTENT_SCRIPT] });
  }
}

/** Sends a command to every frame of the tab, starting the content script first when needed. */
export async function sendTranslate(tabId: number, cmd: Command, extra: Partial<CommandMessage> = {}, frameId?: number): Promise<unknown> {
  if (cmd !== 'status' && cmd !== 'ping') await ensureTranslator(tabId);
  const msg: CommandMessage = { type: CMD, cmd, ...extra };
  return chrome.tabs.sendMessage(tabId, msg, frameId != null ? { frameId } : {}).catch(() => undefined);
}

/** The top frame's translation status, or undefined when translation never ran in the tab. */
export async function translateStatus(tabId: number): Promise<TranslateStatus | undefined> {
  return (await chrome.tabs.sendMessage(tabId, { type: CMD, cmd: 'status' } satisfies CommandMessage, { frameId: 0 }).catch(() => undefined)) as
    | TranslateStatus
    | undefined;
}
