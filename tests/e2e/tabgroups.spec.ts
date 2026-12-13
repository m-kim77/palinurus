import { expect, mockSettings, openSettings, test } from './fixtures';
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

test('the AI tabs show as a tab group named after the model; dragging a tab in or out adds or removes it', async ({ context, openPanel }) => {
  const { page: panel, tabId } = await openPanel(site.url + '/', mockSettings(llm.url));
  const other = await context.newPage();
  await other.goto(site.url + '/page2.html');
  const otherId: number = await panel.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)!.id!, other.url());
  const groupOf = (id: number) => panel.evaluate(async (i) => (await chrome.tabs.get(i)).groupId, id);

  // The picked tab is put in the group.
  await expect.poll(() => groupOf(tabId)).toBeGreaterThan(0);
  const groupId = await groupOf(tabId);
  const info = await panel.evaluate((g) => chrome.tabGroups.get(g), groupId);
  // The chat's model (a local server's: the default colour) while nothing runs.
  expect(info).toMatchObject({ title: 'mock-model', color: 'cyan' });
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
  await openSettings(panel, 'agent');
  await panel.getByTestId('group-tabs').uncheck();
  await expect.poll(() => groupOf(tabId)).toBe(-1);
  await panel.getByTestId('tab-chat').click();
  await expect(panel.getByTestId('scope-tab')).toHaveCount(1);
});

test('a second Pilot group that lands in the window (a tab dragged out and back) is merged into the first', async ({ openPanel }) => {
  const { page: panel, tabId } = await openPanel(site.url + '/', mockSettings(llm.url));
  const groupOf = (id: number) => panel.evaluate(async (i) => (await chrome.tabs.get(i)).groupId, id);
  await expect.poll(() => groupOf(tabId)).toBeGreaterThan(0);
  const first = await groupOf(tabId);
  // A chat tab in another window gets that window's own Pilot group.
  const otherId: number = await panel.evaluate(async (u) => (await chrome.windows.create({ url: u })).tabs![0].id!, site.url + '/page2.html');
  await panel.getByTestId('target-select').selectOption(String(otherId));
  await expect.poll(() => groupOf(otherId)).toBeGreaterThan(0);
  const second = await groupOf(otherId);
  expect(second).not.toBe(first);
  // That group is dragged into the first window, next to the first group.
  await panel.evaluate(async ([g, t]) => {
    const w = (await chrome.tabs.get(t)).windowId;
    await chrome.tabGroups.move(g, { windowId: w, index: -1 });
  }, [second, tabId]);
  await expect.poll(() => groupOf(otherId)).toBe(first);
  const pilots = await panel.evaluate(async (t) => (await chrome.tabGroups.query({ windowId: (await chrome.tabs.get(t)).windowId })).filter((g) => g.title === 'mock-model').length, tabId);
  expect(pilots).toBe(1);
  await expect(panel.getByTestId('scope-tab')).toHaveCount(2);
});

test('a renamed two-tab AI group merges into the destination window’s AI group', async ({ openPanel }) => {
  const { page, tabId } = await openPanel(site.url + '/', mockSettings(llm.url));
  const current = () => page.evaluate((id) => chrome.tabs.get(id), tabId);
  await expect.poll(async () => (await current()).groupId).toBeGreaterThan(0);
  const { groupId, windowId } = await current();
  const ids = await page.evaluate(async (url) => {
    const win = await chrome.windows.create({ url: [url + '/page2.html', url + '/spa.html'], focused: false });
    return win.tabs!.map((tab) => tab.id!);
  }, site.url);
  for (const id of ids) await page.getByTestId('target-select').selectOption(String(id));
  const groups = () => page.evaluate((tabs) => Promise.all(tabs.map(async (id) => (await chrome.tabs.get(id)).groupId)), ids);
  await expect.poll(async () => {
    const [a, b] = await groups();
    return a > 0 && a === b && a !== groupId;
  }).toBe(true);
  await page.evaluate(async ({ source, windowId }) => {
    await chrome.tabGroups.update(source, { title: 'Custom name' });
    await chrome.tabGroups.move(source, { windowId, index: -1 });
  }, { source: (await groups())[0], windowId });
  await expect.poll(groups).toEqual([groupId, groupId]);
  await expect(page.getByTestId('scope-tab')).toHaveCount(3);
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

test('a user tab group named the same as the model keeps its tabs and does not pull unselected siblings into scope', async ({ context, openPanel }) => {
  const pageA = await context.newPage();
  await pageA.goto(site.url + '/page2.html');
  const pageB = await context.newPage();
  await pageB.goto(site.url + '/spa.html');
  const { page: panel, tabId } = await openPanel(site.url + '/', mockSettings(llm.url));
  const [tabA, tabB] = await panel.evaluate(
    async ([uA, uB]) => {
      const all = await chrome.tabs.query({});
      return [all.find((t) => t.url === uA)!.id!, all.find((t) => t.url === uB)!.id!];
    },
    [pageA.url(), pageB.url()],
  );
  const userGroup = await panel.evaluate(async ([a, b]) => {
    const g = await chrome.tabs.group({ tabIds: [a, b] });
    await chrome.tabGroups.update(g, { title: 'mock-model', color: 'cyan' });
    return g;
  }, [tabA, tabB]);

  // Wait until the panel's own group is created and labeled "mock-model" before adding tab A.
  await expect
    .poll(() =>
      panel.evaluate(async (id) => {
        const g = (await chrome.tabs.get(id)).groupId;
        return g > 0 ? (await chrome.tabGroups.get(g)).title : '';
      }, tabId),
    )
    .toBe('mock-model');

  await panel.getByTestId('target-select').selectOption(String(tabA));
  await expect(panel.getByTestId('scope-tab')).toHaveCount(2);
  await panel.waitForTimeout(500);
  await expect(panel.getByTestId('scope-tab')).toHaveCount(2);
  expect(await panel.evaluate(async (id) => (await chrome.tabs.get(id)).groupId, tabA)).toBe(userGroup);
  expect(await panel.evaluate(async (id) => (await chrome.tabs.get(id)).groupId, tabB)).toBe(userGroup);
});

test('moving an AI-managed tab across windows into an existing user group named the same as the model does not pull sibling tabs into scope', async ({ openPanel }) => {
  const { page: panel, tabId } = await openPanel(site.url + '/', mockSettings(llm.url));
  const groupOf = (id: number) => panel.evaluate(async (i) => (await chrome.tabs.get(i)).groupId, id);

  // Wait until the AI tab in window 1 is grouped and labeled "mock-model".
  await expect
    .poll(() =>
      panel.evaluate(async (id) => {
        const g = (await chrome.tabs.get(id)).groupId;
        return g > 0 ? (await chrome.tabGroups.get(g)).title : '';
      }, tabId),
    )
    .toBe('mock-model');
  await expect(panel.getByTestId('scope-tab')).toHaveCount(1);

  // Open window 2 with two tabs in a user-owned group also named "mock-model" (same color).
  const win2 = await panel.evaluate(async ([u1, u2]) => {
    const w = await chrome.windows.create({ url: [u1, u2] });
    const tabA = w.tabs![0].id!;
    const tabB = w.tabs![1].id!;
    const groupId = await chrome.tabs.group({ tabIds: [tabA, tabB], createProperties: { windowId: w.id! } });
    await chrome.tabGroups.update(groupId, { title: 'mock-model', color: 'cyan' });
    return { windowId: w.id!, tabA, tabB, groupId };
  }, [site.url + '/page2.html', site.url + '/spa.html']);

  // Move the AI-managed tab from window 1 directly into window 2's user group.
  await panel.evaluate(async ([g, id]) => {
    await chrome.tabs.group({ groupId: g, tabIds: [id] });
  }, [win2.groupId, tabId]);

  await panel.waitForTimeout(500);
  await expect(panel.getByTestId('scope-tab')).toHaveCount(1);
  expect(await groupOf(tabId)).toBe(win2.groupId);
  expect(await groupOf(win2.tabA)).toBe(win2.groupId);
  expect(await groupOf(win2.tabB)).toBe(win2.groupId);
  const win2Group = await panel.evaluate((g) => chrome.tabGroups.get(g), win2.groupId);
  expect(win2Group.title).toBe('mock-model');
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
