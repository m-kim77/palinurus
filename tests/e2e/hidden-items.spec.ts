import { randomBytes } from 'node:crypto';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { expect, test, type Panel } from './fixtures';
import { freePort, mcpClient, textOf } from './mcp-client';
import { startSite } from './servers';

// A page can hide form fields from people (a 6px section with 1px checkboxes). The AI is told not to
// touch them; the user gets a notice that says where they are. The notice never blocks the AI.

let site: Awaited<ReturnType<typeof startSite>>;
test.beforeAll(async () => {
  site = await startSite();
});
test.afterAll(() => site.close());

async function connect(openPanel: (url: string, settings?: object) => Promise<Panel>, path: string): Promise<{ panel: Panel; client: Client }> {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const panel = await openPanel(site.url + path, { bridge: { enabled: true, port, token } });
  const client = await mcpClient('claude-code', port, token);
  await expect(panel.page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
  return { panel, client };
}

const call = (client: Client, name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });

test('a page with hidden checkboxes gets a card with its rows, a marker on the page, and Dismiss keeps it away', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel, '/steps.html');
  const { page, target } = panel;
  try {
    const out = textOf(await call(client, 'navigate', { url: `${site.url}/hidden-trap.html` }));
    // The AI is told, and its work was not held up: the answer came with the page.
    expect(out).toContain('(hidden from people)');

    const card = page.getByTestId('bridge-hidden-card');
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('bridge-hidden-row')).toHaveCount(2);
    await expect(page.getByTestId('bridge-hidden-origin')).toHaveText(new URL(site.url).origin);
    await expect(card).toContainText('예(확인)');
    await expect(card).toContainText('evt1BonusY');
    await expect(card).toContainText('반드시');

    // "Show on page" draws an outline (inside a closed shadow root: only its host is in the page's DOM) and changes nothing.
    await page.getByTestId('bridge-hidden-show').first().click();
    await expect(target.locator('[data-palinurus="highlight"]')).toHaveCount(1);
    const box = await target.evaluate(() => {
      const host = document.querySelector('[data-palinurus="highlight"]') as HTMLElement;
      return { pointer: getComputedStyle(host).pointerEvents, checked: (document.querySelector('#bonus_yes') as HTMLInputElement).checked, title: document.title };
    });
    expect(box).toEqual({ pointer: 'none', checked: false, title: 'Year-end event' });
    // The marker is not page text or an element for the AI.
    const again = textOf(await call(client, 'get_page'));
    expect(again).not.toContain('highlight');
    await expect(target.locator('[data-palinurus="highlight"]')).toHaveCount(0, { timeout: 10_000 });

    // The same snapshot again does not bring the card back after Dismiss.
    await page.getByTestId('bridge-hidden-dismiss').click();
    await expect(card).toHaveCount(0);
    await call(client, 'get_page');
    await expect(card).toHaveCount(0);
  } finally {
    await client.close();
  }
});

test('a page with only screen-reader-only texts gets no card, and the card goes when the tab moves on', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel, '/steps.html');
  try {
    await call(client, 'navigate', { url: `${site.url}/hidden-sr-only.html` });
    await call(client, 'get_page');
    await expect(panel.page.getByTestId('bridge-hidden-card')).toHaveCount(0);

    await call(client, 'navigate', { url: `${site.url}/hidden-trap.html` });
    await expect(panel.page.getByTestId('bridge-hidden-card')).toBeVisible({ timeout: 15_000 });
    await call(client, 'navigate', { url: `${site.url}/hidden-sr-only.html` });
    await expect(panel.page.getByTestId('bridge-hidden-card')).toHaveCount(0, { timeout: 15_000 });
  } finally {
    await client.close();
  }
});
