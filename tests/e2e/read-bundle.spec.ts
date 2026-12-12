import { randomBytes } from 'node:crypto';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { expect, test, type Panel } from './fixtures';
import { freePort, mcpClient, textOf, type Content } from './mcp-client';
import { startSite } from './servers';

// The read bundle (load_all, search_text, list_images, view_images) end to end, called the way an
// MCP client calls them: through a real bridge process and the real extension's side panel.

let site: Awaited<ReturnType<typeof startSite>>;
test.beforeAll(async () => {
  site = await startSite();
});
test.afterAll(() => site.close());

async function connect(openPanel: (url: string, settings?: object) => Promise<Panel>, path: string, settings: object = {}): Promise<{ panel: Panel; client: Client }> {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const panel = await openPanel(site.url + path, { ...settings, bridge: { enabled: true, port, token } });
  const client = await mcpClient('claude-code', port, token);
  await expect(panel.page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
  return { panel, client };
}

const call = async (client: Client, name: string, args: Record<string, unknown> = {}) => textOf(await client.callTool({ name, arguments: args }));

test('load_all loads an infinite feed to its end by scrolling only, and search_text finds what it loaded', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel, '/infinite.html');
  try {
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['load_all', 'search_text', 'list_images', 'view_images']));
    await expect(panel.target.locator('.item')).toHaveCount(10);

    const summary = await call(client, 'load_all', {});
    expect(summary).toContain('stopped: end reached');
    expect(summary).toMatch(/scrolled to the bottom/i);
    expect(Number(/(\d+) requests? caused/.exec(summary)?.[1])).toBeGreaterThanOrEqual(4);
    expect(summary).toContain('Item 11');
    // A summary (and the page snapshot every action returns), never the whole text.
    expect(summary.length).toBeLessThan(6000);
    await expect(panel.target.locator('.item')).toHaveCount(50);
    await expect(panel.target.locator('#more')).toHaveAttribute('data-pressed', '0');
    expect(await panel.target.evaluate(() => innerHeight + scrollY >= document.documentElement.scrollHeight - 2)).toBe(true);

    const found = await call(client, 'search_text', { query: 'item 4\\d', regex: true, max_matches: 3 });
    expect(found).toContain('Showing 3 of 10 matches');
    const offset = Number(/offset (\d+)/.exec(found)?.[1]);
    expect(await call(client, 'get_page_text', { offset })).toMatch(/^Page text \(\d+-\d+ of \d+ chars[^]*\nItem 40/);

    // A pattern that backtracks without end is stopped, not left to hang the panel.
    const slow = await client.callTool({ name: 'search_text', arguments: { query: '(a+)+b', regex: true } });
    expect(slow.isError).toBe(true);
    expect(textOf(slow)).toMatch(/stopped/);
    expect(textOf(await client.callTool({ name: 'search_text', arguments: { query: '(oops', regex: true } }))).toMatch(/regular expression/i);
  } finally {
    await client.close();
  }
});

test('load_all scrolls a virtualized list inside its container and keeps the rows it removed', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel, '/virtual.html');
  try {
    const summary = await call(client, 'load_all', { max_rounds: 999 });
    expect(summary).toContain('stopped: end reached');
    expect(summary).toContain('Scrolled: div#feed');
    // The page itself no longer holds the first rows.
    await expect(panel.target.getByText('Virtual row 1', { exact: true })).toHaveCount(0);

    const text = await call(client, 'get_page_text', {});
    expect(text).toMatch(/collected while scrolling/);
    expect(text).toContain('Virtual row 1\n');
    const last = await call(client, 'search_text', { query: 'Virtual row 500' });
    expect(last).toContain('1 match');
    const all = await call(client, 'search_text', { query: 'virtual row', max_matches: 1 });
    expect(all).toContain('of 500 matches');
    // The status line repeats from row to row; joining at the overlap keeps every one.
    expect(await call(client, 'search_text', { query: 'Active', max_matches: 1 })).toContain('of 334 matches');
    expect(await call(client, 'search_text', { query: 'Idle', max_matches: 1 })).toContain('of 166 matches');

    // A navigation drops what was collected.
    await call(client, 'navigate', { url: `${site.url}/virtual.html` });
    expect(await call(client, 'get_page_text', {})).not.toMatch(/collected while scrolling/);
  } finally {
    await client.close();
  }
});

test('load_all loads the list inside an open dialog, not the page behind it', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel, '/modal.html');
  try {
    await expect(panel.target.locator('#modal-list .item')).toHaveCount(10);
    const summary = await call(client, 'load_all', {});
    expect(summary).toContain('stopped: end reached');
    expect(summary).toContain('Scrolled: div#modal-list');
    await expect(panel.target.locator('#modal-list .item')).toHaveCount(50);
    // The page behind the dialog stays where it was.
    expect(await panel.target.evaluate(() => scrollY)).toBe(0);
    expect(await call(client, 'search_text', { query: 'Item 50' })).toContain('1 match');
  } finally {
    await client.close();
  }
});

test('list_images lists the gallery as a table, and view_images shows chosen ones on one numbered sheet', async ({ openPanel }) => {
  const { client } = await connect(openPanel, '/gallery.html');
  try {
    const list = await call(client, 'list_images', { limit: 10 });
    const lines = list.split('\n');
    expect(lines[0]).toMatch(/^i1  600×200  background  "Hero banner"  http:\/\/127\.0\.0\.1:\d+\/img\/600x200\.png/);
    expect(list).toMatch(/i2  300×200  \(natural 300×200\)  picture  "Picture element"/);
    expect(list).toMatch(/i3  320×180  poster  "Clip"  .*\/img\/320x180\.png/);
    expect(list).toMatch(/data:image\/png \(208B\)/);
    expect(list).toMatch(/"Product 1".*link http:\/\/127\.0\.0\.1:\d+\/item\/1/);
    expect(list).not.toContain('tiny icon');
    // 24 products (one shown twice), hero, picture, poster, inline, broken = 29; the 16 px icon is skipped.
    expect(list).toMatch(/Shown 10 \(i1–i10\) of 29 images; 1 skipped as smaller than 50 px; 19 remaining \(call again with offset=10\)/);
    const brokenId = /^(i\d+) .*"Broken"/m.exec(list)?.[1];
    expect(brokenId).toBeTruthy();

    const inView = await call(client, 'list_images', { in_view_only: true, limit: 200 });
    expect(inView).toContain('in view');
    expect(inView).not.toMatch(/^i\d+ (?!.*in view)/m);

    const result = await client.callTool({ name: 'view_images', arguments: { ids: ['i1', 'i2', 'i3', brokenId, 'i99'] } });
    const content = result.content as Content;
    expect(result.isError).toBeFalsy();
    expect(content[0].text).toContain('4 images in a 2×2 grid of 256 px cells');
    expect(content[0].text).toMatch(new RegExp(`${brokenId} → .*missing\\.png \\(not loaded: HTTP 404\\)`));
    expect(content[0].text).toContain('left out: i99');
    expect(content[1]).toMatchObject({ type: 'image', mimeType: 'image/jpeg' });
    expect(content[1].data!.length).toBeGreaterThan(2000);
  } finally {
    await client.close();
  }
});

test('view_images uses the bytes the tab already has, fetches the rest without cookies, and keeps to the site limit', async ({ openPanel }) => {
  const port = new URL(site.url).port;
  const { client } = await connect(openPanel, '/lazy.html', { siteLimit: { enabled: true, allow: `127.0.0.1:${port}` } });
  try {
    // Load the page again through the tool, so its requests are recorded.
    await call(client, 'navigate', { url: `${site.url}/lazy.html` });
    const hits = (path: string) => site.log.filter((r) => r.path === path);
    const seen = hits('/img/90x90.png');
    expect(seen.at(-1)?.headers.cookie).toContain('session=lazy-secret');

    const list = await call(client, 'list_images', {});
    const idOf = (alt: string) => new RegExp(`^(i\\d+) .*"${alt}"`, 'm').exec(list)?.[1];
    const ids = [idOf('Loaded by the page'), idOf('Not loaded yet'), idOf('On another site')];
    expect(ids.every(Boolean)).toBe(true);

    const text = await call(client, 'view_images', { ids });
    expect(text).toContain(`${ids[0]} → ${site.url}/img/90x90.png\n`);
    expect(text).toMatch(new RegExp(`${ids[2]} → .*92x92\\.png \\(not loaded: outside the allowed sites`));
    // The image the page already loaded was not requested again.
    expect(hits('/img/90x90.png')).toHaveLength(seen.length);
    // The image the page had not loaded was fetched once, with no cookie.
    const lazy = hits('/img/91x91.png');
    expect(lazy).toHaveLength(1);
    expect(lazy[0].headers.cookie).toBeUndefined();
    // Nothing was sent to the site outside the limit.
    expect(hits('/img/92x92.png')).toHaveLength(0);
  } finally {
    await client.close();
  }
});
