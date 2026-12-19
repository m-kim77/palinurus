import { randomBytes } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect, mockSettings, test } from './fixtures';
import { freePort, mcpClient, textOf } from './mcp-client';
import { startMockLLM, startSite } from './servers';

// What the user is told when a session waits for them (workspaces §7), behind the sessionScreen
// setting: the toolbar badge counts the waits, the session's tab group turns red, a Chrome
// notification names the session (when the setting allows), and all of it clears when the wait ends.
// Clicking a real notification is Chrome's own and cannot be driven here (see use-wait-notes unit test).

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

const badgeText = (page: Page) => page.evaluate(() => chrome.action.getBadgeText({}));
const laneNotes = (page: Page) =>
  page.evaluate(async () => Object.entries(await chrome.notifications.getAll()).filter(([id]) => id.startsWith('palinurus-lane:')).map(([id]) => id));
const redGroups = (page: Page) => page.evaluate(async () => (await chrome.tabGroups.query({ color: 'red' })).map((g) => g.title ?? ''));

async function waitingSession(openPanel: (url: string, settings?: object) => Promise<{ page: Page; target: Page; tabId: number }>, more: object = {}) {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const panel = await openPanel(site.url + '/', { ...mockSettings(llm.url), sessionScreen: true, bridge: { enabled: true, port, token }, ...more });
  const claude = await mcpClient('claude-code', port, token);
  await expect(panel.page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
  const snap = textOf(await claude.callTool({ name: 'get_page', arguments: {} }));
  const pay = Number(/\[(\d+)\] button "Pay now"/.exec(snap)?.[1]);
  return { ...panel, claude, waiting: () => claude.callTool({ name: 'click', arguments: { ref: pay } }) };
}

test('a session that waits for an approval is counted on the badge, marks its group red and sends a notification, and all of it clears when it is answered', async ({ openPanel }) => {
  const { page, claude, waiting } = await waitingSession(openPanel);
  try {
    expect(await badgeText(page)).toBe('');
    const call = waiting();

    await expect.poll(() => badgeText(page)).toBe('1');
    await expect.poll(() => laneNotes(page)).toHaveLength(1);
    await expect.poll(() => redGroups(page)).toEqual([expect.stringContaining('Claude Code ①')]);

    // The session's own screen answers it; the wait is over everywhere.
    await page.getByTestId('waiting-chip').click();
    await page.getByTestId('waiting-strip-go').click();
    await page.getByTestId('bridge-confirm-allow').click();
    expect((await call).isError).toBeUndefined();
    await expect.poll(() => badgeText(page)).toBe('');
    await expect.poll(() => laneNotes(page)).toEqual([]);
    await expect.poll(() => redGroups(page)).toEqual([]);
  } finally {
    await claude.close();
  }
});

test('with the notification setting off the badge and the group mark stay, and no notification is made', async ({ openPanel }) => {
  const { page, claude, waiting } = await waitingSession(openPanel, { notifyWaits: false });
  try {
    const call = waiting();

    await expect.poll(() => badgeText(page)).toBe('1');
    await expect.poll(() => redGroups(page)).toHaveLength(1);
    expect(await laneNotes(page)).toEqual([]);

    await page.getByTestId('waiting-chip').click();
    await page.getByTestId('waiting-strip-go').click();
    await page.getByTestId('bridge-confirm-deny').click();
    await call;
    await expect.poll(() => badgeText(page)).toBe('');
  } finally {
    await claude.close();
  }
});

test('with the session screen off a wait keeps the old "!" badge and makes no session notification', async ({ openPanel }) => {
  const { page, claude, waiting } = await waitingSession(openPanel, { sessionScreen: false });
  try {
    const call = waiting();

    await expect.poll(() => badgeText(page)).toBe('!');
    expect(await laneNotes(page)).toEqual([]);

    await page.getByTestId('bridge-confirm-deny').click();
    await call;
    await expect.poll(() => badgeText(page)).toBe('');
  } finally {
    await claude.close();
  }
});
