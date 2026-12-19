import type { Page } from '@playwright/test';
import { expect, mockSettings, newChatOnScreen, test } from './fixtures';
import { startMockLLM, startSite } from './servers';
import { unfoldContext } from './context-line';

// Several conversation tabs in Chat (session-screen §2, §8; workspaces §3.1), behind the hidden
// sessionScreen setting. The switcher used here is a stand-in for tests; the session tab row
// replaces it. Each view keeps its own tabs, tab group, chat and draft; the run lock is per
// workspace, so a second view can send while the first runs.

let site: Awaited<ReturnType<typeof startSite>>;
let llm: Awaited<ReturnType<typeof startMockLLM>>;
test.beforeAll(async () => {
  site = await startSite();
  llm = await startMockLLM();
});
test.afterAll(async () => {
  await site.close();
  await llm.close();
});

const groupOf = (panel: Page, id: number) => panel.evaluate(async (i) => (await chrome.tabs.get(i)).groupId, id);
const groupTitle = (panel: Page, group: number) => panel.evaluate(async (g) => (await chrome.tabGroups.get(g)).title, group);
const tabIdOf = (panel: Page, url: string) => panel.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)!.id!, url);
/** The number of tabs the view's work-target row shows (`N개`). */
const tabCount = async (view: ReturnType<Page['getByTestId']>, n: number) => {
  await unfoldContext(view);
  await expect(view.getByTestId('work-target-current')).toContainText(`${n}개`);
};

test('two conversation tabs keep their own tabs, tab group, chat and draft', async ({ context, openPanel }) => {
  const { page, tabId, target } = await openPanel(site.url + '/', { ...mockSettings(llm.url), sessionScreen: true });
  const one = page.getByTestId('chat-view-v1');
  const two = page.getByTestId('chat-view-v2');

  // The first view has the tab the panel was opened on, in the chat's own group.
  await expect(page.getByTestId('chat-view-switcher')).toBeVisible();
  await tabCount(one, 1);
  await expect.poll(() => groupOf(page, tabId)).toBeGreaterThan(0);
  const firstGroup = await groupOf(page, tabId);
  await expect.poll(() => groupTitle(page, firstGroup)).toBe('mock-model');

  // A second view: empty, on the same model, a lane of its own.
  await page.getByTestId('session-add').click();
  await expect(two).toBeVisible();
  await expect(one).toBeHidden();
  await expect(page.getByTestId('session-tab-v1')).toHaveText('Mock ①');
  await expect(page.getByTestId('session-tab-v2')).toHaveText('Mock ②');
  await tabCount(two, 0);

  // The first view's tab is that view's: putting it into the second asks first and names its owner.
  await target.bringToFront();
  await expect(page.getByTestId('session-tab-v1')).toHaveAttribute('aria-selected', 'true');
  await page.getByTestId('session-tab-v2').click();
  await unfoldContext(two);
  await two.getByTestId('work-target-add').click();
  await expect(page.getByTestId('move-tab-sheet')).toHaveAttribute('data-kind', 'taken');
  await expect(page.getByTestId('move-tab-owner')).toContainText('Mock ①');
  await page.getByTestId('move-tab-cancel').click();
  await tabCount(two, 0);

  // It takes a tab of its own: that tab is in a group of its own, under the view's name.
  const other = await context.newPage();
  await other.goto(`${site.url}/page2.html`);
  const otherId = await tabIdOf(page, other.url());
  await expect(two.getByTestId('work-target-add')).toBeEnabled();
  await two.getByTestId('work-target-add').click();
  await page.getByTestId('move-tab-confirm').click();
  await tabCount(two, 1);
  await expect.poll(() => groupOf(page, otherId)).toBeGreaterThan(0);
  const secondGroup = await groupOf(page, otherId);
  expect(secondGroup).not.toBe(firstGroup);
  await expect.poll(() => groupTitle(page, secondGroup)).toBe('Mock ②');
  expect(await groupOf(page, tabId)).toBe(firstGroup);

  // A draft in the second view.
  await two.getByTestId('chat-input').fill('draft two');

  // The run lock is per workspace (workspaces §5.1): the second view has a lane of its own, so
  // while the first view runs its send stays available and nothing is refused or lost.
  await page.getByTestId('session-tab-v1').click();
  await one.getByTestId('chat-input').fill('scenario:interrupt');
  await one.getByTestId('send').click();
  await expect(one.getByTestId('stop')).toBeVisible();
  await page.getByTestId('session-tab-v2').click();
  await expect(two.getByTestId('send')).toBeEnabled();
  await expect(two.getByTestId('stop')).toHaveCount(0);
  await expect(two.getByText('다른 세션이 작업 중입니다. 끝난 뒤 보내세요.')).toHaveCount(0);
  await expect(two.getByTestId('chat-input')).toHaveValue('draft two');
  await page.getByTestId('session-tab-v1').click();
  await one.getByTestId('stop').click();
  await expect(one.getByTestId('stop')).toHaveCount(0);
  await newChatOnScreen(one);

  // Each view its own draft and chat.
  await expect(one).toBeVisible();
  await expect(one.getByTestId('chat-input')).toHaveValue('');
  await one.getByTestId('chat-input').fill('hello one');
  await one.getByTestId('send').click();
  await expect(one.getByTestId('msg-assistant').last()).toHaveText('OK');
  await expect(one.getByTestId('msg-user')).toHaveCount(1);
  await page.getByTestId('session-tab-v2').click();
  await expect(two.getByTestId('chat-input')).toHaveValue('draft two');
  await expect(two.getByTestId('msg-user')).toHaveCount(0);
  await tabCount(two, 1);

  // Now the second view runs in its own tab, and only its chat shows it.
  await page.getByTestId('session-tab-v2').click();
  await expect(two.getByTestId('send')).toBeEnabled();
  await two.getByTestId('send').click();
  await expect(two.getByTestId('msg-assistant').last()).toHaveText('OK');
  await expect(two.getByTestId('msg-user')).toHaveText(/draft two/);
  await expect(one.getByTestId('msg-user')).toHaveCount(1);
  expect(await groupOf(page, otherId)).toBe(secondGroup);
  expect(await groupOf(page, tabId)).toBe(firstGroup);

  // A reopened panel brings both views back, each with its own chat and draft.
  await two.getByTestId('chat-input').fill('kept for later');
  await page.waitForTimeout(400);
  await page.reload();
  await expect(page.getByTestId('session-tab-v2')).toBeVisible();
  await page.getByTestId('session-tab-v2').click();
  await expect(two.getByTestId('chat-input')).toHaveValue('kept for later');
  await expect(two.getByTestId('msg-user')).toHaveText(/draft two/);
  await tabCount(two, 1);
  await page.getByTestId('session-tab-v1').click();
  await expect(one.getByTestId('msg-user')).toHaveText(/hello one/);
});

test('with the setting off the panel has one conversation and no switcher', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await expect(page.getByTestId('chat-input')).toBeVisible();
  await expect(page.getByTestId('chat-view-switcher')).toHaveCount(0);
  await expect(page.locator('[data-testid^="chat-view-v"]')).toHaveCount(1);
});
