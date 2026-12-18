import { randomBytes } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect, mockSettings, test } from './fixtures';
import { freePort, mcpClient, textOf } from './mcp-client';
import { startMockLLM, startSite } from './servers';

// The direct chat runs in a lane of its own (workspaces §3.1, §4): its tab is in the chat's group,
// backed by the lane. An MCP session starts in a new tab while the chat runs and takes the tab over
// only once the chat is idle (workspaces §3.1, §5.1: the lock is per workspace, so it is never "busy").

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

async function withChatAndSession(
  openPanel: (url: string, settings: Record<string, unknown>) => Promise<{ page: Page; tabId: number }>,
  run: (ctx: { page: Page; tabId: number; chatGroup: number; claude: Awaited<ReturnType<typeof mcpClient>> }) => Promise<void>,
) {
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
    await run({ page, tabId, chatGroup, claude });
  } finally {
    await claude.close();
  }
}

test('an MCP session starts in a new tab while the chat runs, and the chat keeps its tab, group and run', async ({ openPanel }) => {
  await withChatAndSession(openPanel, async ({ page, tabId, chatGroup, claude }) => {
    await page.getByTestId('chat-input').fill('scenario:interrupt');
    await page.getByTestId('send').click();
    await expect(page.getByTestId('stop')).toBeVisible();

    // Another workspace runs at once (the lock is per workspace): not "busy", but it cannot have
    // the chat's tab, so it starts in a new one and says so.
    // list_tabs is read-only: before the session's first browser action it lists nothing and takes no tab.
    expect(textOf(await claude.callTool({ name: 'list_tabs', arguments: {} }))).toContain('아직 배정된 탭이 없습니다');
    await expect(page.getByTestId('scope-tab')).toHaveCount(1);
    const text = textOf(await claude.callTool({ name: 'get_page', arguments: {} }));
    expect(text).not.toContain('busy');
    expect(text).toContain('started in a new tab');
    expect(text).not.toContain('Test Shop Login');
    await expect(page.getByTestId('scope-tab')).toHaveCount(1);
    await expect(page.getByTestId('stop')).toBeVisible();
    expect(await groupOf(page, tabId)).toBe(chatGroup);

    await page.getByTestId('stop').click();
    await expect(page.getByTestId('stop')).toHaveCount(0);
    await expect(page.getByTestId('scope-tab')).toHaveCount(1);
    expect(await groupOf(page, tabId)).toBe(chatGroup);
  });
});

test('an MCP session takes the chat’s tab over once the chat is idle', async ({ openPanel }) => {
  await withChatAndSession(openPanel, async ({ page, tabId, chatGroup, claude }) => {
    // Idle: the first session takes the chat's tab over (§3.1). It moves from the chat's lane to
    // the session's, and from the chat's group to the session's.
    expect(textOf(await claude.callTool({ name: 'get_page', arguments: {} }))).toContain('Test Shop Login');
    expect(textOf(await claude.callTool({ name: 'list_tabs', arguments: {} }))).toContain('Test Shop Login');
    await expect(page.getByTestId('scope-tab')).toHaveCount(0);
    await expect.poll(async () => {
      const g = await groupOf(page, tabId);
      return g > 0 && g !== chatGroup ? groupTitle(page, g) : '';
    }).toMatch(/^Claude Code ①/);
  });
});
