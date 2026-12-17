import { randomBytes } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect, mockSettings, test } from './fixtures';
import { freePort, mcpClient, textOf } from './mcp-client';
import { startMockLLM, startSite } from './servers';

// MCP sessions and their lanes' tabs in real Chrome (workspaces §3.1, §4): which tab a session
// starts in, the user's later picks, the chat letting go of a tab a session took, and a tab the
// user takes away mid-call.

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
const groupOf = (panel: Page, id: number) => panel.evaluate(async (i) => (await chrome.tabs.get(i)).groupId, id);
const tabCount = (panel: Page) => panel.evaluate(async () => (await chrome.tabs.query({})).length);

async function bridge(openPanel: (url: string, settings?: object) => Promise<{ page: Page; target: Page; tabId: number }>, more: object = {}) {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const panel = await openPanel(site.url + '/', { ...more, bridge: { enabled: true, port, token } });
  const claude = await mcpClient('claude-code', port, token);
  await expect(panel.page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
  return { ...panel, port, token, claude };
}

test('the only session follows the user’s new pick, and a tab it takes leaves the chat’s tabs', async ({ context, openPanel }) => {
  const { page, claude } = await bridge(openPanel);
  try {
    // The session starts in the tab the user picked; the chat lets go of it (§3.1 handover).
    await expect(page.getByTestId('scope-tab')).toHaveCount(1);
    expect(textOf(await claude.callTool({ name: 'get_page', arguments: {} }))).toContain('Pay now');
    await expect(page.getByTestId('scope-tab')).toHaveCount(0);

    // The user picks another tab in the panel: the next call works there, as before lanes.
    const other = await context.newPage();
    await other.goto(`${site.url}/page2.html`);
    const otherId = await tabIdOf(page, other.url());
    await page.getByTestId('target-select').selectOption(String(otherId));
    const next = textOf(await claude.callTool({ name: 'list_tabs', arguments: {} }));
    expect(next).toMatch(/T2 "Search" — \S*\/page2\.html \(current\)/);
    expect(next).toContain('T1 "Test Shop Login"');
    await expect(page.getByTestId('scope-tab')).toHaveCount(0);
  } finally {
    await claude.close();
  }
});

test('a tab a session has is shown as that session’s in the chat’s picker and cannot be picked', async ({ context, openPanel }) => {
  const { page, claude } = await bridge(openPanel);
  try {
    await claude.callTool({ name: 'get_page', arguments: {} });
    const other = await context.newPage();
    await other.goto(`${site.url}/page2.html`);
    const otherId = await tabIdOf(page, other.url());
    await page.getByTestId('target-select').selectOption(String(otherId));
    expect(textOf(await claude.callTool({ name: 'list_tabs', arguments: {} }))).toMatch(/T2 "Search" .*\(current\)/);
    // The session has T2 now: the chat's picker names it and does not offer it (no pick for the session to follow).
    const option = page.getByTestId('target-select').locator(`option[value="${otherId}"]`);
    await expect(option).toBeDisabled();
    await expect(option).toContainText('Claude Code ① 사용 중');
    await claude.callTool({ name: 'switch_tab', arguments: { tab: 'T1' } });
    expect(textOf(await claude.callTool({ name: 'list_tabs', arguments: {} }))).toMatch(/T1 "Test Shop Login" .*\(current\)/);
  } finally {
    await claude.close();
  }
});

test('a tab the user ungrouped and then picks again goes back into the session’s group', async ({ context, openPanel }) => {
  const { page, tabId, claude } = await bridge(openPanel);
  try {
    await claude.callTool({ name: 'get_page', arguments: {} });
    await expect.poll(() => groupOf(page, tabId)).toBeGreaterThan(0);
    const laneGroup = await groupOf(page, tabId);
    const other = await context.newPage();
    await other.goto(`${site.url}/page2.html`);
    const otherId = await tabIdOf(page, other.url());
    await page.getByTestId('target-select').selectOption(String(otherId));
    await claude.callTool({ name: 'list_tabs', arguments: {} });
    await expect.poll(() => groupOf(page, otherId)).toBe(laneGroup);

    // Ungrouped: the session lets go of it.
    await page.evaluate((id) => chrome.tabs.ungroup(id), otherId);
    await expect.poll(async () => textOf(await claude.callTool({ name: 'list_tabs', arguments: {} }))).not.toContain('page2.html');
    expect(await groupOf(page, otherId)).toBe(-1);

    // Picked again: the session takes it again, and it is in the session's group, not loose.
    await page.getByTestId('target-select').selectOption(String(otherId));
    expect(textOf(await claude.callTool({ name: 'list_tabs', arguments: {} }))).toContain('page2.html');
    await expect.poll(() => groupOf(page, otherId)).toBe(laneGroup);
  } finally {
    await claude.close();
  }
});

test('a pick the chat already used is not followed by the session: only picks made after the chat’s message are', async ({ context, openPanel }) => {
  const { page, claude } = await bridge(openPanel, mockSettings(llm.url));
  try {
    await claude.callTool({ name: 'get_page', arguments: {} });
    const other = await context.newPage();
    await other.goto(`${site.url}/page2.html`);
    const otherId = await tabIdOf(page, other.url());
    // The user picks a tab for the chat and sends a message there.
    await page.getByTestId('target-select').selectOption(String(otherId));
    await page.getByTestId('chat-input').fill('hello');
    await page.getByTestId('send').click();
    await expect(page.getByTestId('msg-assistant').last()).toHaveText('OK');

    // The session's next call keeps to its own tab; the chat keeps its tab.
    expect(textOf(await claude.callTool({ name: 'list_tabs', arguments: {} }))).not.toContain('page2.html');
    await expect(page.getByTestId('scope-tab')).toHaveCount(1);
  } finally {
    await claude.close();
  }
});

test('dragging the tab a chat works in into a session’s group stops the chat, and the tab is the session’s', async ({ context, openPanel }) => {
  const { page, tabId, claude } = await bridge(openPanel, mockSettings(llm.url));
  try {
    await claude.callTool({ name: 'get_page', arguments: {} });
    await expect.poll(() => groupOf(page, tabId)).toBeGreaterThan(0);
    const laneGroup = await groupOf(page, tabId);

    // The chat works in another tab the user picked.
    const other = await context.newPage();
    await other.goto(`${site.url}/page2.html`);
    const otherId = await tabIdOf(page, other.url());
    await page.getByTestId('target-select').selectOption(String(otherId));
    await page.getByTestId('chat-input').fill('scenario:interrupt');
    await page.getByTestId('send').click();
    await expect(page.getByTestId('stop')).toBeVisible();

    // The user drags that tab into Claude Code's group: the chat lets go of it and stops.
    await page.evaluate(([id, g]) => chrome.tabs.group({ groupId: g, tabIds: id }), [otherId, laneGroup] as const);
    await expect(page.getByText(/Claude Code ①이\(가\) T\d+ 탭을 가져가서 멈췄습니다/)).toBeVisible();
    await expect(page.getByTestId('stop')).toHaveCount(0);
    await expect(page.getByTestId('scope-tab')).toHaveCount(0);
    expect(await groupOf(page, otherId)).toBe(laneGroup);
    expect(textOf(await claude.callTool({ name: 'list_tabs', arguments: {} }))).toContain('page2.html');
  } finally {
    await claude.close();
  }
});

test('a second session starts in the tab the user views when the picked one is taken, and a file-only call takes no tab', async ({ context, openPanel }) => {
  const { page, port, token, claude } = await bridge(openPanel);
  const codex = await mcpClient('codex-mcp-client', port, token);
  try {
    await claude.callTool({ name: 'get_page', arguments: {} });

    // Reading files needs no tab: none is opened or taken.
    const before = await tabCount(page);
    const files = await codex.callTool({ name: 'list_files', arguments: {} });
    expect(textOf(files)).not.toContain('new tab');
    expect(await tabCount(page)).toBe(before);

    // The user views a tab no session has: Codex's first browser call starts there (§3.1 rule 2).
    const viewed = await context.newPage();
    await viewed.goto(`${site.url}/page2.html`);
    const viewedId = await tabIdOf(page, viewed.url());
    await page.evaluate((id) => chrome.tabs.update(id, { active: true }), viewedId);
    const first = textOf(await codex.callTool({ name: 'list_tabs', arguments: {} }));
    expect(first).toMatch(/T1 "Search" — \S*\/page2\.html/);
    expect(first).not.toContain('new tab');
    expect(await tabCount(page)).toBe(before + 1);
    expect(textOf(await claude.callTool({ name: 'list_tabs', arguments: {} }))).not.toContain('page2');
  } finally {
    await codex.close();
    await claude.close();
  }
});

test('ungrouping the tab a session waits for approval in stops the call, and the tab is not taken back', async ({ openPanel }) => {
  const { page, target, tabId, claude } = await bridge(openPanel);
  try {
    const snap = textOf(await claude.callTool({ name: 'get_page', arguments: {} }));
    const pay = Number(/\[(\d+)\] button "Pay now"/.exec(snap)?.[1]);
    await expect.poll(() => groupOf(page, tabId)).toBeGreaterThan(0);

    const waiting = claude.callTool({ name: 'click', arguments: { ref: pay } });
    await expect(page.getByTestId('bridge-confirm-bar')).toContainText('Pay now');
    // The user takes the tab out of the session's group while the approval waits.
    await page.evaluate((id) => chrome.tabs.ungroup(id), tabId);
    const out = await waiting;
    expect(out.isError).toBe(true);
    expect(textOf(out)).toContain('took T1 away from this session');
    await expect(page.getByTestId('bridge-confirm-bar')).toHaveCount(0);
    await expect(target.locator('#result')).toHaveText('');

    // The session's next call does not get the tab back.
    const after = textOf(await claude.callTool({ name: 'list_tabs', arguments: {} }));
    expect(after).not.toContain('Test Shop Login');
    await page.waitForTimeout(1000);
    expect(await groupOf(page, tabId)).toBe(-1);
  } finally {
    await claude.close();
  }
});
