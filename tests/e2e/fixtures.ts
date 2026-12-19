import { chromium, test as base, type BrowserContext, type Page } from '@playwright/test';
import { join } from 'node:path';

// EXT_DIR: test a build in another folder (e.g. while dist is in use by a long run).
const EXT_DIR = process.env.EXT_DIR ?? join(import.meta.dirname, '../../dist');

export interface Panel {
  page: Page;
  target: Page;
  tabId: number;
}

export const test = base.extend<{
  context: BrowserContext;
  extensionId: string;
  openPanel: (targetUrl: string, settings?: object) => Promise<Panel>;
}>({
  context: async ({}, use) => {
    const context = await chromium.launchPersistentContext('', {
      channel: 'chromium',
      headless: !process.env.HEADED,
      viewport: { width: 1200, height: 800 },
      // *.test hosts reach the local test servers (web_search tests list them as allowed local
      // hosts); rebind.example.com (and its subdomains) stand for public names whose DNS answers 127.0.0.1.
      args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`, '--host-resolver-rules=MAP *.test 127.0.0.1, MAP rebind.example.com 127.0.0.1, MAP *.rebind.example.com 127.0.0.1'],
    });
    await use(context);
    await context.close();
  },
  extensionId: async ({ context }, use) => {
    let [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent('serviceworker');
    await use(new URL(sw.url()).host);
  },
  openPanel: async ({ context, extensionId }, use) => {
    await use(async (targetUrl, settings) => {
      const target = await context.newPage();
      await target.goto(targetUrl);
      const panel = await context.newPage();
      await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
      // Match on the final URL (after redirects / percent-encoding).
      const tabId: number = await panel.evaluate(async (u) => {
        const tabs = await chrome.tabs.query({});
        const tab = tabs.find((t) => t.url === u) ?? tabs.find((t) => t.url && !t.url.startsWith('chrome-extension://') && t.url !== 'about:blank');
        return tab!.id!;
      }, target.url());
      // The specs assert Korean UI strings, so pin the language unless a test picks one itself.
      await panel.evaluate((s) => chrome.storage.local.set({ settings: s }), { language: 'ko', sessionScreen: false, ...(settings ?? {}) });
      await panel.goto(`chrome-extension://${extensionId}/sidepanel.html?tabId=${tabId}`);
      await panel.setViewportSize({ width: 420, height: 800 });
      return { page: panel, target, tabId };
    });
  },
});

export const expect = test.expect;

export function mockSettings(llmUrl: string, extra: object = {}) {
  return {
    providers: [{ id: 'mock', name: 'Mock', kind: 'openai', baseUrl: llmUrl, model: 'mock-model', ...extra }],
    activeProviderId: 'mock',
    language: 'ko',
    stepLimit: 10,
    autoAttachPage: true,
    // The classic screen unless a spec asks for the session screen (it is the default since G1).
    sessionScreen: false,
  };
}

/** Stores an aptitude result for a model of the mock server, as if the test had been taken. */
export async function seedAptitude(panel: Page, llmUrl: string, verdict: 'autopilot' | 'chat' = 'autopilot', model = 'mock-model') {
  const key = `openai|${llmUrl.replace(/\/+$/, '').toLowerCase()}|${model}`;
  await panel.evaluate((record) => chrome.storage.local.set({ aptitude: { [record.key]: record } }), { key, version: 1, model, at: Date.now(), verdict, tasks: [] });
}

export async function ask(panel: Page, text: string, timeoutMs = 80_000) {
  await panel.getByTestId('chat-input').fill(text);
  await panel.getByTestId('send').click();
  // Wait until the run finishes (send button returns).
  await expect(panel.getByTestId('send')).toBeVisible({ timeout: timeoutMs });
}

/** The settings group each section lives in (the same ids the panel links to). */
const SETTINGS_GROUP: Record<string, string> = {
  models: 'model',
  agent: 'chat',
  quick: 'chat',
  confirm: 'safety',
  autoallow: 'safety',
  sites: 'safety',
  vault: 'safety',
  terminal: 'tools',
  web: 'tools',
  files: 'tools',
  translate: 'tools',
  mcp: 'tools',
  dev: 'tools',
  general: 'data',
  usage: 'data',
  storage: 'data',
  backup: 'data',
};

/** Opens the Settings tab on the screen that holds `section`, unfolding the developer block when it is inside. */
export async function openSettings(panel: Page, section: keyof typeof SETTINGS_GROUP | string) {
  const group = SETTINGS_GROUP[section];
  if (!group) throw new Error(`unknown settings section: ${section}`);
  await panel.getByTestId('tab-settings').click();
  if (await panel.getByTestId('settings-back').count()) await panel.getByTestId('settings-back').click();
  await panel.getByTestId(`settings-group-${group}`).click();
  if (section === 'mcp' || section === 'dev') {
    const fold = panel.getByTestId('settings-dev-fold');
    if ((await fold.getAttribute('open')) === null) await fold.locator('summary').click();
  }
}

export async function openAutomation(panel: Page) {
  await panel.getByTestId('tab-settings').click();
  if (await panel.getByTestId('settings-back').count()) await panel.getByTestId('settings-back').click();
  await panel.getByTestId('settings-group-auto').click();
  await expect(panel.getByTestId('tab-settings')).toHaveAttribute('aria-selected', 'true');
}

/** Automation screen: unfolds "Run options" (start URL, stop at a failure, reset) on the cases screen. */
export async function openAutoOptions(panel: Page) {
  await panel.getByTestId('auto-view-cases').click();
  const fold = panel.getByTestId('auto-options');
  if ((await fold.getAttribute('open')) === null) await fold.locator('summary').click();
}

/** New chat on the session screen: it is under the composer's ⋯ (G1), not in a head row. */
export async function newChatOnScreen(scope: Page | import('@playwright/test').Locator) {
  await scope.getByTestId('chat-more-btn').click();
  await scope.getByTestId('new-chat').click();
}
