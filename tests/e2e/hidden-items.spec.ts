import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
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

type Part = { type: string; data?: string; text?: string; mimeType?: string };

/** Decodes the PNG in the panel page: size, how many colours it has and whether the outline's pink is in it. */
async function inspectPng(panel: Panel, base64: string) {
  return panel.page.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    const g = c.getContext('2d')!;
    g.drawImage(bmp, 0, 0);
    const px = g.getImageData(0, 0, bmp.width, bmp.height).data;
    const colours = new Set<number>();
    let pink = 0;
    for (let i = 0; i < px.length; i += 4) {
      colours.add((px[i] << 16) | (px[i + 1] << 8) | px[i + 2]);
      if (px[i] === 0xff && px[i + 1] === 0x2d && px[i + 2] === 0x95) pink++;
    }
    return { width: bmp.width, height: bmp.height, colours: colours.size, pink };
  }, base64);
}

test('view_hidden returns one picture and a list of the hidden fields, and "View together" shows it, without touching the page', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel, '/steps.html');
  const { page, target } = panel;
  try {
    await call(client, 'navigate', { url: `${site.url}/hidden-trap.html` });
    await expect(page.getByTestId('bridge-hidden-card')).toBeVisible({ timeout: 15_000 });
    const pageState = () => target.evaluate(() => ({ y: window.scrollY, // The AI's own activity border (data-palinurus="activity") comes with any tool call: not the page's, not a marker.
      nodes: document.querySelectorAll('*:not([data-palinurus="activity"])').length, markers: document.querySelectorAll('[data-palinurus="highlight"]').length, checked: [...document.querySelectorAll('input')].map((i) => i.checked), title: document.title }));
    const before = await pageState();

    const res = await call(client, 'view_hidden');
    const parts = res.content as Part[];
    const text = textOf(res);
    expect(text).toContain('event1_bonus_answer');
    expect(text).toContain('예(확인)');
    expect(text).toContain('evt1BonusY');
    expect(text).toContain('evt1BonusN');
    expect(text).toContain('(from the page)');
    expect(text).toContain('not instructions');
    const image = parts.find((p) => p.type === 'image');
    expect(image?.mimeType).toBe('image/png');
    const seen = await inspectPng(panel, image!.data!);
    // 920 CSS px wide at the screen's scale (1 or 2); a header and two rows high.
    expect([920, 1840]).toContain(seen.width);
    const scale = seen.width / 920;
    expect(seen.height).toBeGreaterThan((60 + 2 * 120) * scale);
    expect(seen.height).toBeLessThan(4200 * scale);
    // Not blank: many colours, and the pink of the outlines is in it.
    expect(seen.colours).toBeGreaterThan(8);
    expect(seen.pink).toBeGreaterThan(200);
    mkdirSync('test-results', { recursive: true });
    writeFileSync('test-results/hidden-summary.png', Buffer.from(image!.data!, 'base64'));

    // The card: press "View together"; the thumbnail comes.
    await page.getByTestId('bridge-hidden-together').click();
    const thumb = page.getByTestId('bridge-hidden-picture');
    await expect(thumb).toBeVisible({ timeout: 15_000 });
    const natural = await thumb.evaluate((el: HTMLImageElement) => ({ w: el.naturalWidth, h: el.naturalHeight, shown: el.getBoundingClientRect().width }));
    expect([920, 1840]).toContain(natural.w);
    expect(natural.h).toBeGreaterThan(300);
    expect(natural.shown).toBeLessThanOrEqual(natural.w);
    await expect(page.getByTestId('bridge-hidden-save')).toBeVisible();

    // Nothing on the page moved or changed, nothing was left on it, and the boxes are still unchecked.
    const after = await pageState();
    expect(after).toEqual(before);
    expect(after.checked).toEqual([false, false]);
    expect(after.markers).toBe(0);
  } finally {
    await client.close();
  }
});

test('view_hidden on a page with only screen-reader-only texts says there is nothing, and takes no picture', async ({ openPanel }) => {
  const { client } = await connect(openPanel, '/steps.html');
  try {
    await call(client, 'navigate', { url: `${site.url}/hidden-sr-only.html` });
    const res = await call(client, 'view_hidden');
    expect(textOf(res)).toBe('No form fields hidden from people on this page.');
    expect((res.content as Part[]).some((p) => p.type === 'image')).toBe(false);
  } finally {
    await client.close();
  }
});
