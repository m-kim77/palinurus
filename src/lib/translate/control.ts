// Starting the translation content script in a tab and sending it commands;
// used by the side panel, the right-click menu and the keyboard shortcut.
import type { Settings } from '../settings-store';
import { CMD, type Command, type CommandMessage, type TranslateStatus, type TranslateView } from './protocol';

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

/** What the content script is told of the settings: language and display options, nothing secret. */
export function translateView(s: Settings): TranslateView {
  const tr = s.translate ?? {};
  const siteEngines: Record<string, NonNullable<typeof tr.engine>> = {};
  if (tr.sites) {
    for (const [host, rule] of Object.entries(tr.sites)) {
      if (rule?.engine) siteEngines[host] = rule.engine;
    }
  }
  return {
    language: s.language,
    target: tr.target,
    mode: tr.mode,
    style: tr.style,
    engine: tr.engine,
    ...(Object.keys(siteEngines).length ? { siteEngines } : {}),
    imageMinSize: tr.imageMinSize,
    imageMaxSide: tr.imageMaxSide,
  };
}

/** Tells every tab's content script (where one is running) about changed settings. */
export async function broadcastView(view: TranslateView): Promise<void> {
  const tabs = await chrome.tabs.query({});
  const msg: CommandMessage = { type: CMD, cmd: 'view', view };
  await Promise.all(tabs.map((tab) => (tab.id == null ? undefined : chrome.tabs.sendMessage(tab.id, msg).catch(() => undefined))));
}
