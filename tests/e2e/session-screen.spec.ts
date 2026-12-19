import { randomBytes } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect, mockSettings, test } from './fixtures';
import { freePort, mcpClient, textOf } from './mcp-client';
import { startMockLLM, startSite } from './servers';
import { unfoldContext } from './context-line';

// The session screen's work-target row and waiting strip (session-screen §2; workspaces §6.3,
// §7.1), behind the hidden sessionScreen setting: a session lists only its own tabs, a tab goes to
// another session only after a sheet that names its owner, the panel follows the tab the user
// switches to, and an approval is given on its own session's screen, never from the strip.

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

const tabIdOf = (panel: Page, url: string) => panel.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)!.id!, url);

/** The tab ids the shown session's work-target list has: opens the list and closes it again. */
async function listed(page: Page): Promise<number[]> {
  await unfoldContext(page);
  const current = page.getByTestId('work-target-current');
  if (await current.isDisabled()) return [];
  await current.click();
  const ids = await page.locator('[data-testid^="work-target-item-"]').evaluateAll((els) => els.map((e) => Number(e.getAttribute('data-testid')!.replace('work-target-item-', ''))));
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('work-target-list')).toHaveCount(0);
  return ids;
}

/** The shown session's list has exactly these tabs (its tab info loads a moment after the screen shows). */
const expectListed = (page: Page, ids: number[]) =>
  expect.poll(async () => (await listed(page)).sort((a, b) => a - b), { timeout: 10_000 }).toEqual([...ids].sort((a, b) => a - b));

/** A panel with the session screen on, a second conversation tab (v2) and the tab it picked. */
async function twoViews(context: import('@playwright/test').BrowserContext, openPanel: (url: string, settings?: object) => Promise<{ page: Page; target: Page; tabId: number }>, more: object = {}) {
  const panel = await openPanel(site.url + '/', { ...mockSettings(llm.url), sessionScreen: true, ...more });
  const { page } = panel;
  await page.getByTestId('session-add').click();
  await expect(page.getByTestId('chat-view-v2')).toBeVisible();
  const other = await context.newPage();
  await other.goto(`${site.url}/page2.html`);
  const otherId = await tabIdOf(page, other.url());
  // The tab in front goes into v2 through its work-target row (a free tab: the sheet just confirms).
  const two = page.getByTestId('chat-view-v2');
  await unfoldContext(two);
  await expect(two.getByTestId('work-target-add')).toBeEnabled();
  await two.getByTestId('work-target-add').click();
  await page.getByTestId('move-tab-confirm').click();
  await expect(two.getByTestId('work-target-current')).toContainText('1개');
  return { ...panel, other, otherId };
}

test('a session lists only its own tabs, and clicking one only brings it to the front', async ({ context, openPanel }) => {
  const { page, tabId, otherId, other } = await twoViews(context, openPanel);

  // v2 (shown) has the tab it picked; v1's tab is the same project's but another session's: not listed.
  await expectListed(page, [otherId]);
  await page.getByTestId('session-tab-v1').click();
  await expectListed(page, [tabId]);

  // Choosing a tab of the list changes the browser's front tab and nothing else: the session stays v1, with its tab.
  await page.getByTestId('session-tab-v2').click();
  await unfoldContext(page);
  await page.getByTestId('work-target-current').click();
  await page.getByTestId(`work-target-item-${otherId}`).click();
  await expect.poll(() => page.evaluate(async (id) => (await chrome.tabs.get(id)).active, otherId)).toBe(true);
  await expect(page.getByTestId('session-tab-v2')).toHaveAttribute('aria-selected', 'true');
  await expectListed(page, [otherId]);
  await other.close();
});

test('an MCP session’s tabs are not in the conversations’ lists, and its own screen lists only them', async ({ context, openPanel }) => {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const { page, tabId, otherId } = await twoViews(context, openPanel, { bridge: { enabled: true, port, token } });
  const claude = await mcpClient('claude-code', port, token);
  try {
    await expect(page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
    // Its first call takes the tab the user picked last (v2's); v2 was resting.
    expect(textOf(await claude.callTool({ name: 'get_page', arguments: {} }))).toContain('Search');
    await expect(page.getByText('Claude Code ①').first()).toBeVisible();

    await page.getByRole('tab', { name: /Claude Code ①/ }).click();
    await expect(page.getByTestId('external-session')).toBeVisible();
    await expectListed(page, [otherId]);

    // The conversations do not list it: v2 gave it up, v1 keeps its own.
    await page.getByTestId('session-tab-v2').click();
    await expectListed(page, []);
    await page.getByTestId('session-tab-v1').click();
    await expectListed(page, [tabId]);
  } finally {
    await claude.close();
  }
});

test('putting the tab in front into another session asks first, naming its owner and the run that would stop', async ({ context, openPanel }) => {
  const { page, tabId, otherId, other } = await twoViews(context, openPanel);
  const two = page.getByTestId('chat-view-v2');

  // v2 starts a run that keeps going.
  await two.getByTestId('chat-input').fill('scenario:interrupt');
  await two.getByTestId('send').click();
  await expect(two.getByTestId('stop')).toBeVisible();

  // The user looks at v2's tab; the panel follows it to v2, then the user opens v1 and asks to put this tab in v1.
  await other.bringToFront();
  await expect(page.getByTestId('session-tab-v2')).toHaveAttribute('aria-selected', 'true');
  await page.getByTestId('session-tab-v1').click();
  await unfoldContext(page);
  await expect(page.getByTestId('work-target-add')).toBeEnabled();
  await page.getByTestId('work-target-add').click();

  const sheet = page.getByTestId('move-tab-sheet');
  await expect(sheet).toBeVisible();
  await expect(sheet).toHaveAttribute('data-kind', 'taken');
  await expect(page.getByTestId('move-tab-owner')).toContainText('Mock ②');
  await expect(page.getByTestId('move-tab-owner')).toHaveAttribute('data-stops', 'true');

  // Nothing moves until the user confirms: cancel leaves everything as it was, and v2's run goes on.
  await page.getByTestId('move-tab-cancel').click();
  await expect(sheet).toHaveCount(0);
  await expectListed(page, [tabId]);
  await expect(two.getByTestId('stop')).toBeAttached();

  // Confirmed: the tab is v1's, and v2's run on it stops.
  await page.getByTestId('work-target-add').click();
  await page.getByTestId('move-tab-confirm').click();
  await expect(sheet).toHaveCount(0);
  await expectListed(page, [tabId, otherId]);
  await expect(two.getByTestId('stop')).toHaveCount(0);
  await page.getByTestId('session-tab-v2').click();
  await expectListed(page, []);
});

test('the panel follows the session of a tab the user switches to', async ({ context, openPanel }) => {
  const { page, target, other } = await twoViews(context, openPanel);

  await other.bringToFront();
  await expect(page.getByTestId('session-tab-v2')).toHaveAttribute('aria-selected', 'true');
  await target.bringToFront();
  await expect(page.getByTestId('session-tab-v1')).toHaveAttribute('aria-selected', 'true');
});

test('an approval waiting in another session is reached from the strip, but can only be given on that session’s screen', async ({ openPanel }) => {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const { page, target } = await openPanel(site.url + '/', { ...mockSettings(llm.url), sessionScreen: true, bridge: { enabled: true, port, token } });
  const claude = await mcpClient('claude-code', port, token);
  try {
    await expect(page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
    const snap = textOf(await claude.callTool({ name: 'get_page', arguments: {} }));
    const pay = Number(/\[(\d+)\] button "Pay now"/.exec(snap)?.[1]);
    const waiting = claude.callTool({ name: 'click', arguments: { ref: pay } });

    // The conversation's screen has no card of the session's: only the strip says it waits, and it can only go there.
    const chip = page.getByTestId('waiting-chip');
    await expect(chip).toBeVisible();
    await chip.click();
    const strip = page.getByTestId('waiting-popover');
    await expect(page.getByTestId('waiting-strip-label')).toContainText('Claude Code ①');
    await expect(page.getByTestId('waiting-strip-label')).toContainText('승인 대기');
    await expect(page.getByTestId('bridge-confirm-bar')).toHaveCount(0);
    await expect(page.getByTestId('bridge-confirm-allow')).toHaveCount(0);
    await expect(strip.getByRole('button')).toHaveCount(1);

    // Other top tabs: the same, no card to answer there either.
    await page.getByTestId('tab-settings').click();
    await expect(chip).toBeVisible();
    await expect(page.getByTestId('bridge-confirm-bar')).toHaveCount(0);
    await expect(page.getByTestId('bridge-confirm-allow')).toHaveCount(0);

    // Going there only switches the screen: the call still waits, and nothing was clicked.
    await chip.click();
    await page.getByTestId('waiting-strip-go').click();
    await expect(page.getByTestId('external-session')).toBeVisible();
    await expect(page.getByTestId('bridge-confirm-bar')).toContainText('Pay now');
    await expect(target.locator('#result')).toHaveText('');
    await expect(strip).toHaveCount(0);

    // Allowed on its own screen.
    await page.getByTestId('bridge-confirm-allow').click();
    expect((await waiting).isError).toBeUndefined();
    await expect(target.locator('#result')).not.toHaveText('');
  } finally {
    await claude.close();
  }
});

test('with the setting off the panel has no work-target row and no strip', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));

  await expect(page.getByTestId('work-target')).toHaveCount(0);
  await expect(page.getByTestId('waiting-chip')).toHaveCount(0);
  await expect(page.getByTestId('session-tabs')).toHaveCount(0);
});
