import { noteOwnSwitch } from './own-switches';

/**
 * Shows a tab and puts its window on top. Verification forms (간편인증) often open in a popup
 * window that slips behind the browser: once it is filled, the user has to see it to go on.
 * Returns false when the tab or window could not be brought forward; that is never an error.
 */
export async function bringTabToFront(tabId: number): Promise<boolean> {
  try {
    const tab = await chrome.tabs.get(tabId);
    // The extension's own switch: the panel does not follow it to another session.
    await noteOwnSwitch(tabId);
    await chrome.tabs.update(tabId, { active: true });
    if (tab.windowId != null) await chrome.windows.update(tab.windowId, { focused: true });
    return true;
  } catch {
    return false;
  }
}
