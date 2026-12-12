import { randomBytes } from 'node:crypto';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { imageSize } from '../../src/lib/read/image-size';
import { expect, test, type Panel } from './fixtures';
import { freePort, mcpClient, textOf, type Content } from './mcp-client';
import { startSite } from './servers';

// load_all's start point, upward loading, hard time limit and shrinking pages; read state per MCP
// client; screenshot's overview and parts. Called the way an MCP client calls them: through real
// bridge processes and the real extension's side panel.

let site: Awaited<ReturnType<typeof startSite>>;
test.beforeAll(async () => {
  site = await startSite();
});
test.afterAll(() => site.close());

async function connect(openPanel: (url: string, settings?: object) => Promise<Panel>, path: string): Promise<{ panel: Panel; client: Client; port: number; token: string }> {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const panel = await openPanel(site.url + path, { bridge: { enabled: true, port, token } });
  const client = await mcpClient('claude-code', port, token);
  await expect(panel.page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
  return { panel, client, port, token };
}

const call = async (client: Client, name: string, args: Record<string, unknown> = {}) => textOf(await client.callTool({ name, arguments: args }));

/** Pixel size of a base64 JPEG/PNG. */
const sizeOf = (data: string) => {
  const s = imageSize(Uint8Array.from(Buffer.from(data, 'base64')));
  if (!s) throw new Error('not an image the test can measure');
  return { width: s.w, height: s.h };
};

test('load_all starts where the page is scrolled, says rows above it were never seen, and gets them with from_top', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel, '/virtual.html');
  try {
    await panel.target.evaluate(() => {
      const feed = document.getElementById('feed')!;
      feed.scrollTop = 8000;
      feed.dispatchEvent(new Event('scroll'));
    });
    const summary = await call(client, 'load_all', { max_rounds: 999 });
    expect(summary).toContain('stopped: end reached');
    expect(summary).toMatch(/started 8000 px below the top/);
    expect(summary).toContain('from_top: true');
    expect(await call(client, 'search_text', { query: 'Virtual row 1(?!\\d)', regex: true })).toMatch(/No matches/);

    const again = await call(client, 'load_all', { max_rounds: 999, from_top: true });
    expect(again).not.toContain('from_top');
    expect(await call(client, 'search_text', { query: 'virtual row', max_matches: 1 })).toContain('of 500 matches');
  } finally {
    await client.close();
  }
});

test('load_all with direction up loads a chat history to its first message and ends at the top', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel, '/chat.html');
  try {
    await expect(panel.target.locator('.msg')).toHaveCount(20);
    const summary = await call(client, 'load_all', { direction: 'up' });
    expect(summary).toContain('stopped: end reached');
    expect(summary).toMatch(/scrolled to the top/i);
    await expect(panel.target.locator('.msg')).toHaveCount(100);
    expect(await panel.target.evaluate(() => document.getElementById('log')!.scrollTop)).toBe(0);
    const all = await call(client, 'search_text', { query: 'Message ', max_matches: 1 });
    expect(all).toContain('of 100 matches');
    // In page order: the oldest first.
    const first = await call(client, 'search_text', { query: 'Message 1(?!\\d)', regex: true });
    const last = await call(client, 'search_text', { query: 'Message 100' });
    expect(Number(/offset (\d+)/.exec(first)?.[1])).toBeLessThan(Number(/offset (\d+)/.exec(last)?.[1]));
  } finally {
    await client.close();
  }
});

test('load_all keeps every row of a list that drops its oldest rows as it loads new ones', async ({ openPanel }) => {
  // Seven rounds of loading: slow when the whole suite runs at once.
  test.setTimeout(120_000);
  const { panel, client } = await connect(openPanel, '/shrink.html');
  try {
    // One page of rows loads per round; 7 pages to load, then two quiet rounds.
    const summary = await call(client, 'load_all', { max_seconds: 90 });
    expect(summary).toContain('stopped: end reached');
    await expect(panel.target.locator('.row')).toHaveCount(30);
    await expect(panel.target.getByText('Shrink row 1', { exact: true })).toHaveCount(0);
    expect(await call(client, 'search_text', { query: 'Shrink row ', max_matches: 1 })).toContain('of 100 matches');
  } finally {
    await client.close();
  }
});

test('load_all holds max_seconds on a slow, endless feed and ends scrolled to the bottom', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel, '/slow-feed.html');
  try {
    const started = Date.now();
    const summary = await call(client, 'load_all', { max_seconds: 4 });
    const took = Date.now() - started;
    expect(summary).toContain('stopped: time limit');
    expect(summary).toMatch(/scrolled to the bottom/i);
    // 4 s plus about a second, plus the bridge and the page snapshot the action returns.
    expect(took).toBeLessThan(7000);
    expect(await panel.target.evaluate(() => innerHeight + scrollY >= document.documentElement.scrollHeight - 2)).toBe(true);
  } finally {
    await client.close();
  }
});

test('two MCP clients on one tab keep their own collected text and image ids', async ({ openPanel }) => {
  const { client: claude, port, token } = await connect(openPanel, '/virtual.html');
  const codex = await mcpClient('codex-mcp-client', port, token);
  try {
    await call(claude, 'load_all', { max_rounds: 999 });
    expect(await call(claude, 'get_page_text', {})).toMatch(/collected while scrolling/);
    const live = await call(codex, 'get_page_text', {});
    expect(live).not.toMatch(/collected while scrolling/);
    expect(live).not.toContain('Virtual row 1\n');

    await call(codex, 'navigate', { url: `${site.url}/gallery.html` });
    expect(await call(codex, 'list_images', { limit: 5 })).toMatch(/^i1 /);
    const crossed = await codex.callTool({ name: 'view_images', arguments: { ids: ['i1'] } });
    expect(crossed.isError).toBeFalsy();
    const other = await claude.callTool({ name: 'view_images', arguments: { ids: ['i1'] } });
    expect(other.isError).toBe(true);
    expect(textOf(other)).toMatch(/call list_images first/i);
  } finally {
    await codex.close();
    await claude.close();
  }
});

test('screenshot overview shows the whole page in one image with its parts, and parts come at full scale without moving the view', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel, '/longpage.html');
  try {
    await panel.target.evaluate(() => scrollTo(0, 300));
    const overview = await client.callTool({ name: 'screenshot', arguments: { overview: true } });
    const oc = overview.content as Content;
    expect(oc[0].text).toMatch(/The page is 5650 px high: 8 parts of one screen \(800 px\) each/);
    expect(oc.filter((c) => c.type === 'image')).toHaveLength(1);
    const os = sizeOf(oc[1].data!);
    expect(Math.max(os.width, os.height)).toBeLessThanOrEqual(1568);
    expect(os.height).toBeGreaterThan(1400);

    const parts = await client.callTool({ name: 'screenshot', arguments: { parts: [2, 8, 3, 4] } });
    const pc = parts.content as Content;
    expect(pc[0].text).toMatch(/Part 2 of 8 \(y 800–1600 px\)/);
    expect(pc[0].text).toMatch(/Part 8 of 8 \(y 5600–5650 px\)/);
    expect(pc[0].text).toMatch(/4 — at most 3 parts per call/);
    const images = pc.filter((c) => c.type === 'image').map((c) => sizeOf(c.data!));
    expect(images).toHaveLength(3);
    expect(images.map((s) => s.height)).toEqual([800, 50, 800]);
    expect(images[0].width).toBeGreaterThan(1100);
    expect(await panel.target.evaluate(() => scrollY)).toBe(300);

    const plain = await client.callTool({ name: 'screenshot', arguments: {} });
    expect((plain.content as Content)[0].text).toBe('Screenshot attached.');
    const bad = await client.callTool({ name: 'screenshot', arguments: { part: 99 } });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toMatch(/no such part \(the page has 8\)/);
  } finally {
    await client.close();
  }
});

test('screenshot parts of a page that scrolls inside a box are taken by scrolling it and putting it back', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel, '/longpage.html?container=1');
  try {
    await panel.target.evaluate(() => (document.getElementById('app')!.scrollTop = 200));
    const parts = await client.callTool({ name: 'screenshot', arguments: { parts: [1, 2] } });
    const pc = parts.content as Content;
    expect(pc[0].text).toMatch(/The page is 5600 px high: 8 parts of one screen \(750 px\) each/);
    const images = pc.filter((c) => c.type === 'image').map((c) => sizeOf(c.data!));
    expect(images).toHaveLength(2);
    expect(images.map((s) => s.height)).toEqual([750, 750]);
    expect(await panel.target.evaluate(() => document.getElementById('app')!.scrollTop)).toBe(200);
    // The fixed header hidden for part 2 is shown again.
    expect(await panel.target.evaluate(() => getComputedStyle(document.querySelector('header')!).visibility)).toBe('visible');
  } finally {
    await client.close();
  }
});
