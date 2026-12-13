import { randomBytes } from 'node:crypto';
import { expect, test } from './fixtures';
import { freePort, mcpClient, textOf } from './mcp-client';
import { startSite } from './servers';

// The "AI at work" indicators, driven by a real MCP client: border, chip and cursor in the page,
// the side panel's list, the tab group's title; never in what the AI reads or sees.

let site: Awaited<ReturnType<typeof startSite>>;
test.beforeAll(async () => {
  site = await startSite();
});
test.afterAll(() => site.close());

test('an MCP client shows who works where, out of the way of its own reading, clicks and screenshots', async ({ openPanel }) => {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const { page, target, tabId } = await openPanel(site.url + '/', { bridge: { enabled: true, port, token } });
  const claude = await mcpClient('claude-code', port, token);
  try {
    await expect(page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
    const snap = textOf(await claude.callTool({ name: 'get_page', arguments: {} }));
    const host = target.locator('[data-palinurus="activity"]');
    await expect(host).toHaveCount(1);
    await expect(host).toHaveAttribute('aria-hidden', 'true');
    // The chip's words are not in the snapshot or the page's text.
    expect(snap).not.toContain('Claude Code');
    expect(textOf(await claude.callTool({ name: 'get_page_text', arguments: {} }))).not.toContain('Claude Code');

    // The side panel says who works in which tab, and the tab group's title follows.
    await expect(page.getByTestId('activity-mcp')).toContainText('Claude Code');
    await expect(page.getByTestId('activity-mcp')).toContainText('get_page_text');
    await expect(page.getByTestId('activity-stop')).toHaveCount(0);
    // Who and what on one line, not split into rows.
    const what = await page.getByTestId('activity-mcp').locator('.activity-what').boundingBox();
    expect(what!.height).toBeLessThan(24);
    const groupTitle = () => page.evaluate(async (t) => {
      const g = (await chrome.tabs.get(t)).groupId;
      return g > 0 ? (await chrome.tabGroups.get(g)).title : '';
    }, tabId);
    await expect.poll(groupTitle).toMatch(/^Claude Code · /);

    // A screenshot is taken with the indicators hidden (the page sees the host's style change).
    await target.evaluate(() => {
      const h = document.querySelector('[data-palinurus="activity"]') as HTMLElement;
      const w = window as unknown as { seen: string[] };
      w.seen = [];
      new MutationObserver(() => w.seen.push(h.style.visibility)).observe(h, { attributes: true, attributeFilter: ['style'] });
    });
    await claude.callTool({ name: 'screenshot', arguments: {} });
    expect(await target.evaluate(() => (window as unknown as { seen: string[] }).seen)).toEqual(['hidden', 'visible']);

    // A click still lands on its button, the cursor having moved there first.
    const fresh = textOf(await claude.callTool({ name: 'get_page', arguments: {} }));
    const far = Number(/\[(\d+)\] button "Far away button"/.exec(fresh)?.[1]);
    expect(far).toBeGreaterThan(0);
    const clicked = textOf(await claude.callTool({ name: 'click', arguments: { ref: far } }));
    expect(clicked).toContain('Clicked');
    await expect(target.locator('#result')).toHaveText('Far button clicked');

    // Turning the bridge off takes the indicators away.
    await page.evaluate(async () => {
      const { settings } = await chrome.storage.local.get('settings');
      await chrome.storage.local.set({ settings: { ...settings, bridge: { ...settings.bridge, enabled: false } } });
    });
    await expect(host).toHaveCount(0);
    await expect(page.getByTestId('activity-bar')).toHaveCount(0);
  } finally {
    await claude.close();
  }
});

test('closing the side panel right after a call takes the border away', async ({ openPanel }) => {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const { page, target } = await openPanel(site.url + '/', { bridge: { enabled: true, port, token } });
  const claude = await mcpClient('claude-code', port, token);
  try {
    await expect(page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
    await claude.callTool({ name: 'get_page', arguments: {} });
    const host = target.locator('[data-palinurus="activity"]');
    await expect(host).toHaveCount(1);
    // Within the client's quiet time: only the background worker is left to clear it.
    await page.close();
    await expect(host).toHaveCount(0, { timeout: 5_000 });
  } finally {
    await claude.close();
  }
});
