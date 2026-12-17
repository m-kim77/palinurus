import { randomBytes } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect, mockSettings, test } from './fixtures';
import { freePort, mcpClient, textOf } from './mcp-client';
import { startMockLLM, startSite } from './servers';

// The direct chat runs in a lane of its own (workspaces §3.1, §4): its tab is in the chat's group,
// backed by the lane, and no MCP session takes it while the chat runs.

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

test('the chat’s tab is in the chat’s group; an MCP session gets nothing while the chat runs and takes the tab over once it is idle', async ({ openPanel }) => {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const { page, tabId } = await openPanel(site.url + '/', { ...mockSettings(llm.url), bridge: { enabled: true, port, token } });
  const claude = await mcpClient('claude-code', port, token);
  try {
    await expect(page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
    // The chat's lane has the tab: it is in the chat's group, under the chat's label (the model).
    await expect.poll(() => groupOf(page, tabId)).toBeGreaterThan(0);
    const chatGroup = await groupOf(page, tabId);
    await expect.poll(() => groupTitle(page, chatGroup)).toBe('mock-model');
    await expect(page.getByTestId('scope-tab')).toHaveCount(1);

    // The chat runs in it.
    await page.getByTestId('chat-input').fill('scenario:interrupt');
    await page.getByTestId('send').click();
    await expect(page.getByTestId('stop')).toBeVisible();

    // Claude Code's call while the chat runs (the run lock is still one for the panel): it gets
    // nothing, and the chat keeps its tab, its group and its run.
    const busy = await claude.callTool({ name: 'list_tabs', arguments: {} });
    expect(textOf(busy)).toContain('busy');
    await expect(page.getByTestId('scope-tab')).toHaveCount(1);
    await expect(page.getByTestId('stop')).toBeVisible();
    expect(await groupOf(page, tabId)).toBe(chatGroup);

    await page.getByTestId('stop').click();
    await expect(page.getByTestId('stop')).toHaveCount(0);
    await expect(page.getByTestId('scope-tab')).toHaveCount(1);

    // Idle now: the first session takes the chat's tab over (§3.1). It moves from the chat's lane to
    // the session's, and from the chat's group to the session's.
    expect(textOf(await claude.callTool({ name: 'list_tabs', arguments: {} }))).toContain('Test Shop Login');
    await expect(page.getByTestId('scope-tab')).toHaveCount(0);
    await expect.poll(async () => {
      const g = await groupOf(page, tabId);
      return g > 0 && g !== chatGroup ? groupTitle(page, g) : '';
    }).toMatch(/^Claude Code ①/);
  } finally {
    await claude.close();
  }
});

test('with nothing picked, the chat takes the viewed tab into its lane, and its group shows it', async ({ context, openPanel }) => {
  const { page, tabId } = await openPanel(site.url + '/', mockSettings(llm.url));
  await expect.poll(() => groupOf(page, tabId)).toBeGreaterThan(0);
  // The user lets go of the picked tab: the chat follows the viewed tab again, and the group goes.
  await page.getByTestId('scope-remove').first().click();
  await expect(page.getByTestId('scope-tab')).toHaveCount(0);
  await expect.poll(() => groupOf(page, tabId)).toBe(-1);

  const other = await context.newPage();
  await other.goto(`${site.url}/page2.html`);
  const otherId = await page.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)!.id!, other.url());
  await page.evaluate((id) => chrome.tabs.update(id, { active: true }), otherId);
  await page.getByTestId('chat-input').fill('hello');
  await page.getByTestId('send').click();
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('OK');
  await expect(page.getByTestId('scope-tab')).toHaveCount(1);
  await expect.poll(() => groupOf(page, otherId)).toBeGreaterThan(0);
  await expect.poll(async () => groupTitle(page, await groupOf(page, otherId))).toBe('mock-model');
});
