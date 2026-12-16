// Service worker: opens the side panel on toolbar click and installs the
// header rule that lets local LLM servers (Ollama etc.) accept our requests.
import { clearOverlay } from './lib/activity/overlay-page';
import { BadgeController } from './lib/badge';
import { applyFixedHeaders, loadFixedHeaders } from './lib/browser/fixed-headers';
import { chatKey } from './lib/chat-session';
import { setLang, t, type LangSetting } from './lib/i18n';
import { NativeHostManager } from './lib/native/host';
import { NotificationController, terminalNotificationKey } from './lib/native/notifications';
import { fromExtensionPage, TERMINAL_PORT_NAME } from './lib/native/protocol';
import { ensureTrustedSessionAccess, PERSONAL_MASK_TAB } from './lib/native/session-values';
import { RESEND_RULE_ID } from './lib/resend/request';
import { loadSettings, normalizeSettings } from './lib/settings-store';
import { broadcastView, sendTranslate, translateView } from './lib/translate/control';
import { startTranslateService } from './lib/translate/engine';
import { STATUS, VIEW, type StatusMessage, type ViewRequest } from './lib/translate/protocol';

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// The settings hold API keys and the MCP pairing token. Content scripts run inside web pages'
// processes, so the extension's storage is closed to them; the translation script is sent the
// few display options it needs instead (TranslateView).
chrome.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});
// Session storage holds each panel's chat, with what the AI read and typed (chatStore.ts), and
// session-only values for users without a vault. Closed to content scripts is Chrome's default
// there; it is set explicitly anyway so a later change cannot open it by accident.
ensureTrustedSessionAccess().catch(() => {});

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

installHeaderRules().catch((e) => console.error('[palinurus] header rule install failed', e));
// Session rules are gone after a browser restart; fixed headers that were left on come back with it.
loadFixedHeaders()
  .then(applyFixedHeaders)
  .catch((e) => console.error('[palinurus] fixed headers not applied', e));
startTranslateService();
const badge = new BadgeController();
/** Open panels (one per window). */
let panels = 0;
let nativeHost!: NativeHostManager;
const notifications = new NotificationController({
  isPanelOpen: () => panels > 0 || nativeHost.hasPanelPorts(),
  onPanelRequested: (windowId) => {
    const sessionId = nativeHost.getStatus().session?.session_id;
    if (sessionId) void chrome.storage.session?.set({ [terminalNotificationKey(windowId)]: sessionId }).catch(() => {});
  },
});
nativeHost = new NativeHostManager({ badge, notifications });

chrome.windows?.getLastFocused?.()
  .then((w) => notifications.setLastWindowId(w?.id))
  .catch(() => {});
chrome.windows?.onFocusChanged?.addListener((windowId) => notifications.setLastWindowId(windowId));
chrome.notifications?.onClicked?.addListener((id) => {
  void notifications.handleNotificationClick(id);
});
chrome.permissions?.onAdded?.addListener((perms) => {
  void nativeHost.handlePermissionAdded(perms);
});
chrome.permissions?.onRemoved?.addListener((perms) => {
  void nativeHost.handlePermissionRemoved(perms);
});
/** The UI language picked in Settings (or the browser's), so menu titles match the panel. */
async function applyLanguage() {
  const { settings } = await chrome.storage.local.get('settings').catch(() => ({ settings: undefined }));
  setLang((settings as { language?: LangSetting } | undefined)?.language);
}

async function installMenus() {
  await applyLanguage();
  await new Promise<void>((resolve) => chrome.contextMenus.removeAll(() => resolve()));
  chrome.contextMenus.create({ id: 'ask-selection', title: t('Palinurus에 "%s" 에 대해 묻기', 'Ask Palinurus about "%s"'), contexts: ['selection'] });
  chrome.contextMenus.create({ id: 'open-panel', title: t('Palinurus 열기', 'Open Palinurus'), contexts: ['page', 'frame', 'link', 'image'] });
  chrome.contextMenus.create({ id: 'tr-selection', title: t('선택한 글 번역', 'Translate selection'), contexts: ['selection'] });
  chrome.contextMenus.create({ id: 'tr-image', title: t('이 이미지 번역', 'Translate this image'), contexts: ['image'] });
  chrome.contextMenus.create({ id: 'tr-page', title: t('페이지 번역 켜기/끄기', 'Translate page on/off'), contexts: ['page', 'frame', 'link', 'image'] });
  chrome.contextMenus.create({ id: 'tr-images', title: t('페이지의 이미지 번역 켜기/끄기', 'Translate images on/off'), contexts: ['page', 'frame', 'link', 'image'] });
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
  // Running translation scripts follow a new target language or display mode.
  const was = translateView(normalizeSettings(changes.settings.oldValue));
  const now = translateView(normalizeSettings(changes.settings.newValue));
  if (JSON.stringify(was) !== JSON.stringify(now)) broadcastView(now).catch(() => {});
});

chrome.runtime.onMessage.addListener((msg: ViewRequest, _sender, reply) => {
  if (badge.handleMessage(msg)) return;
  if (msg?.type !== VIEW) return;
  loadSettings()
    .then((s) => reply(translateView(s)))
    .catch(() => reply(undefined));
  return true; // answered asynchronously
});

// Right-click → the panel opens with the selected text already in the composer.
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (tab?.windowId == null) return;
  if (typeof info.menuItemId === 'string' && info.menuItemId.startsWith('tr-')) {
    if (tab.id == null) return;
    const frameId = info.frameId;
    if (info.menuItemId === 'tr-selection') sendTranslate(tab.id, 'selection', { text: String(info.selectionText ?? '') }, frameId).catch(() => {});
    else if (info.menuItemId === 'tr-image') sendTranslate(tab.id, 'image', { srcUrl: info.srcUrl }, frameId).catch(() => {});
    else if (info.menuItemId === 'tr-page') sendTranslate(tab.id, 'text-toggle').catch(() => {});
    else if (info.menuItemId === 'tr-images') sendTranslate(tab.id, 'images-toggle').catch(() => {});
    return;
  }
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
  if (port.name === TERMINAL_PORT_NAME) {
    if (!fromExtensionPage(port.sender, chrome.runtime.id)) {
      port.disconnect();
      return;
    }
    nativeHost.attachPanelPort(port);
    return;
  }
  if (port.name !== 'sidepanel') return;
  panels += 1;
  void notifications.clearAllWaiting();
  let tabs: number[] = [];
  // Background tabs web_search opened for Google; closed here if the panel goes away mid-search.
  let searchTabs: number[] = [];
  // The panel's "🤖 Pilot" tab groups: the chat's tabs go back to normal tabs when it closes.
  let groups: number[] = [];
  // Tabs with the panel's "AI at work" border: its own timers that would clear them go with it.
  let painted: number[] = [];
  port.onMessage.addListener((msg: { attached?: number[]; searchTabs?: number[]; groups?: number[]; painted?: number[] }) => {
    if (Array.isArray(msg?.painted)) painted = msg.painted;
    if (Array.isArray(msg?.attached)) tabs = msg.attached;
    if (Array.isArray(msg?.searchTabs)) searchTabs = msg.searchTabs;
    if (Array.isArray(msg?.groups)) groups = msg.groups;
  });
  port.onDisconnect.addListener(() => {
    // Detaching also ends any interception on those tabs: what was held goes out unchanged.
    for (const tabId of tabs) chrome.debugger.detach({ tabId }).catch(() => {});
    // A resend cut short by the panel closing must not leave its header rule behind. With another
    // panel still open the rule may be that panel's, in use right now; its own send removes it.
    panels = Math.max(0, panels - 1);
    if (panels === 0) {
      badge.clearPanelAttention();
      chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [RESEND_RULE_ID] }).catch(() => {});
    }
    for (const tabId of searchTabs) chrome.tabs.remove(tabId).catch(() => {});
    for (const tabId of painted) chrome.scripting.executeScript({ target: { tabId }, func: clearOverlay, world: 'ISOLATED' }).catch(() => {});
    for (const groupId of groups) {
      chrome.tabs
        .query({ groupId })
        .then((inGroup) => {
          const ids = inGroup.map((t) => t.id).filter((id): id is number => id != null);
          if (ids.length) return chrome.tabs.ungroup(ids as [number, ...number[]]);
        })
        .catch(() => {});
    }
  });
});

// A panel keeps its chat in session storage (chatStore.ts); it goes with the panel's window, or with
// the tab of sidepanel.html opened as a page. What a closing panel writes after this, the next panel sweeps up.
chrome.windows.onRemoved.addListener((id) => {
  chrome.storage.session.remove(chatKey({ kind: 'window', id })).catch(() => {});
});
chrome.tabs.onRemoved.addListener((id) => {
  chrome.storage.session.remove(PERSONAL_MASK_TAB + id).catch(() => {});
  chrome.storage.session.remove(chatKey({ kind: 'tab', id })).catch(() => {});
});

// ---------- translation: shortcuts, and staying on across page loads ----------

chrome.commands.onCommand.addListener(async (command, tab) => {
  const id = tab?.id ?? (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  if (id == null) return;
  if (command === 'translate-page') sendTranslate(id, 'text-toggle').catch(() => {});
  if (command === 'translate-images') sendTranslate(id, 'images-toggle').catch(() => {});
});

interface TabTranslate {
  host: string;
  text: boolean;
  images: boolean;
}
const TAB_STATE = 'translateTabs';

function hostOf(url?: string): string {
  try {
    return url ? new URL(url).hostname : '';
  } catch {
    return '';
  }
}

async function tabStates(): Promise<Record<string, TabTranslate>> {
  return ((await chrome.storage.session.get(TAB_STATE))[TAB_STATE] as Record<string, TabTranslate> | undefined) ?? {};
}

// The top frame reports what is on; remember it per tab so the next page of the same site
// (the next chapter, a search result) is translated too.
chrome.runtime.onMessage.addListener((msg: StatusMessage, sender) => {
  if (msg?.type !== STATUS || sender.tab?.id == null || sender.frameId !== 0) return;
  const tabId = String(sender.tab.id);
  const { text, images } = msg.status;
  tabStates()
    .then((all) => {
      const before = all[tabId];
      if (!text.on && !images.on) {
        if (!before) return;
        delete all[tabId];
      } else {
        const next = { host: hostOf(sender.tab?.url), text: text.on, images: images.on };
        if (before && before.host === next.host && before.text === next.text && before.images === next.images) return;
        all[tabId] = next;
      }
      return chrome.storage.session.set({ [TAB_STATE]: all });
    })
    .catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status !== 'complete' || !/^(https?|file):/.test(tab.url ?? '')) return;
  Promise.all([tabStates(), loadSettings()])
    .then(([all, settings]) => {
      const host = hostOf(tab.url);
      const state = all[String(tabId)];
      const site = settings.translate?.sites?.[host];
      const same = state && state.host === host;
      const text = (same && state.text) || !!site?.text;
      const images = (same && state.images) || !!site?.images;
      if (text) sendTranslate(tabId, 'text-on').catch(() => {});
      if (images) sendTranslate(tabId, 'images-on').catch(() => {});
    })
    .catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabStates()
    .then((all) => {
      if (!all[String(tabId)]) return;
      delete all[String(tabId)];
      return chrome.storage.session.set({ [TAB_STATE]: all });
    })
    .catch(() => {});
});

applyLanguage().catch(() => {});
