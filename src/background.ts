// Service worker: opens the side panel on toolbar click and installs the
// header rule that lets local LLM servers (Ollama etc.) accept our requests.

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// Ollama (and some other local servers) reject requests whose Origin header is
// a chrome-extension:// URL with 403. Strip Origin from requests made by this
// extension only — web pages are unaffected.
const STRIP_ORIGIN_RULE_ID = 1;

async function installHeaderRules() {
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [STRIP_ORIGIN_RULE_ID],
    addRules: [
      {
        id: STRIP_ORIGIN_RULE_ID,
        priority: 1,
        action: {
          type: chrome.declarativeNetRequest.RuleActionType.MODIFY_HEADERS,
          requestHeaders: [{ header: 'origin', operation: chrome.declarativeNetRequest.HeaderOperation.REMOVE }],
        },
        condition: {
          initiatorDomains: [chrome.runtime.id],
          resourceTypes: [chrome.declarativeNetRequest.ResourceType.XMLHTTPREQUEST],
        },
      },
    ],
  });
}

installHeaderRules().catch((e) => console.error('[browser-pilot] header rule install failed', e));
chrome.runtime.onInstalled.addListener(() => {
  installHeaderRules().catch(() => {});
});

// Each open panel keeps a port here and reports the tabs it attached the
// debugger to. When the panel closes the port disconnects and we detach, so
// Chrome's "started debugging this browser" banner goes away. The panel can't
// do this itself: it is torn down before an async detach call goes through.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'sidepanel') return;
  let tabs: number[] = [];
  port.onMessage.addListener((msg: { attached?: number[] }) => {
    if (Array.isArray(msg?.attached)) tabs = msg.attached;
  });
  port.onDisconnect.addListener(() => {
    for (const tabId of tabs) chrome.debugger.detach({ tabId }).catch(() => {});
  });
});
