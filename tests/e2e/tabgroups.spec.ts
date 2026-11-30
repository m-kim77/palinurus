import { expect, mockSettings, test } from './fixtures';
import { startMockLLM, startSite } from './servers';

let site: Awaited<ReturnType<typeof startSite>>;
let llm: Awaited<ReturnType<typeof startMockLLM>>;

test.beforeAll(async () => {
  site = await startSite();
  llm = await startMockLLM();
});
test.afterAll(() => {
  site.close();
  llm.close();
});

test('the AI tabs show as a "🤖 Pilot" tab group; dragging a tab in or out adds or removes it', async ({ context, openPanel }) => {
  const { page: panel, tabId } = await openPanel(site.url + '/', mockSettings(llm.url));
  const other = await context.newPage();
  await other.goto(site.url + '/page2.html');
  const otherId: number = await panel.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)!.id!, other.url());
  const groupOf = (id: number) => panel.evaluate(async (i) => (await chrome.tabs.get(i)).groupId, id);

  // The picked tab is put in the group.
  await expect.poll(() => groupOf(tabId)).toBeGreaterThan(0);
  const groupId = await groupOf(tabId);
  const info = await panel.evaluate((g) => chrome.tabGroups.get(g), groupId);
  expect(info).toMatchObject({ title: '🤖 Pilot', color: 'purple' });
  expect(await groupOf(otherId)).toBe(-1);

  // Dragging another tab into the group (as the tab strip does) gives it to the AI.
  await panel.evaluate(([g, id]) => chrome.tabs.group({ groupId: g, tabIds: [id] }), [groupId, otherId]);
  await expect(panel.getByTestId('scope-tab')).toHaveCount(2);

  // Taking it out again removes it.
  await panel.evaluate((id) => chrome.tabs.ungroup(id), otherId);
  await expect(panel.getByTestId('scope-tab')).toHaveCount(1);

  // Adding a tab in the panel puts it in the group; removing it takes it out.
  await panel.getByTestId('target-select').selectOption(String(otherId));
  await expect.poll(() => groupOf(otherId)).toBe(groupId);
  await panel.getByTestId('scope-remove').nth(1).click();
  await expect.poll(() => groupOf(otherId)).toBe(-1);
  await expect(panel.getByTestId('scope-tab')).toHaveCount(1);

  // Turning the setting off ungroups the tabs and keeps the AI's tab.
  await panel.getByTestId('tab-settings').click();
  await panel.getByTestId('group-tabs').uncheck();
  await expect.poll(() => groupOf(tabId)).toBe(-1);
  await panel.getByTestId('tab-chat').click();
  await expect(panel.getByTestId('scope-tab')).toHaveCount(1);
});

test('a tab in a group of the user\'s own stays in it', async ({ context, openPanel }) => {
  const own = await context.newPage();
  await own.goto(site.url + '/page2.html');
  const { page: panel, tabId } = await openPanel(site.url + '/', mockSettings(llm.url));
  const ownId: number = await panel.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)!.id!, own.url());
  const userGroup = await panel.evaluate(async (id) => {
    const g = await chrome.tabs.group({ tabIds: [id] });
    await chrome.tabGroups.update(g, { title: 'Work' });
    return g;
  }, ownId);
  await expect.poll(() => panel.evaluate(async (i) => (await chrome.tabs.get(i)).groupId, tabId)).toBeGreaterThan(0);
  await panel.getByTestId('target-select').selectOption(String(ownId));
  await expect(panel.getByTestId('scope-tab')).toHaveCount(2);
  await panel.waitForTimeout(500);
  expect(await panel.evaluate(async (i) => (await chrome.tabs.get(i)).groupId, ownId)).toBe(userGroup);
});

test('closing the panel turns the group back into normal tabs', async ({ context, openPanel }) => {
  const { page: panel, tabId } = await openPanel(site.url + '/', mockSettings(llm.url));
  await expect.poll(() => panel.evaluate(async (i) => (await chrome.tabs.get(i)).groupId, tabId)).toBeGreaterThan(0);
  // A second extension page to look from once the panel is gone.
  const helper = await context.newPage();
  await helper.goto(panel.url().replace(/\?.*$/, '?helper=1&tabId=999999'));
  await panel.close();
  await expect.poll(() => helper.evaluate(async (i) => (await chrome.tabs.get(i)).groupId, tabId), { timeout: 5000 }).toBe(-1);
});
