// Service worker: opens the side panel on toolbar click and installs the
// header rule that lets local LLM servers (Ollama etc.) accept our requests.
import { setLang, t, type LangSetting } from './lib/i18n';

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
/** The UI language picked in Settings (or the browser's), so menu titles match the panel. */
async function applyLanguage() {
  const { settings } = await chrome.storage.local.get('settings').catch(() => ({ settings: undefined }));
  setLang((settings as { language?: LangSetting } | undefined)?.language);
}

async function installMenus() {
  await applyLanguage();
  await new Promise<void>((resolve) => chrome.contextMenus.removeAll(() => resolve()));
  chrome.contextMenus.create({ id: 'ask-selection', title: t('Browser Pilot에 "%s" 에 대해 묻기', 'Ask Browser Pilot about "%s"'), contexts: ['selection'] });
  chrome.contextMenus.create({ id: 'open-panel', title: t('Browser Pilot 열기', 'Open Browser Pilot'), contexts: ['page', 'frame', 'link', 'image'] });
}

chrome.runtime.onInstalled.addListener(() => {
  installHeaderRules().catch(() => {});
  installMenus().catch(() => {});
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.settings) return;
  const before = (changes.settings.oldValue as { language?: string } | undefined)?.language;
  const after = (changes.settings.newValue as { language?: string } | undefined)?.language;
  if (before !== after) installMenus().catch(() => {});
});

// Right-click → the panel opens with the selected text already in the composer.
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (tab?.windowId == null) return;
  // sidePanel.open needs the user gesture, so call it before anything async.
  chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  const selection = info.menuItemId === 'ask-selection' ? String(info.selectionText ?? '').trim().slice(0, 4000) : '';
  applyLanguage()
    .then(() => chrome.storage.session.set({ pendingPrompt: selection ? `${t('다음 내용에 대해 알려줘:', 'Tell me about this:')}\n"${selection}"\n\n` : '' }))
    .catch(() => {});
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
