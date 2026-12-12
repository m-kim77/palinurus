import { randomBytes } from 'node:crypto';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { expect, test, type Panel } from './fixtures';
import { freePort, mcpClient, textOf } from './mcp-client';
import { startSite } from './servers';

// Page detail levels, get_html, the text of cross-origin frames and text shown briefly during an
// action, called the way an MCP client calls them: through a real bridge and the real side panel.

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
const refOf = (text: string, name: string) => Number(new RegExp(`\\[(\\d+)\\][^\\n]*"${name}`).exec(text)?.[1]);

test('get_page shows headings, tables, forms and attributes at full detail, and the setting decides otherwise', async ({ openPanel }) => {
  const { client } = await connect(openPanel, '/detail.html', { pageDetail: 'compact' });
  try {
    const compact = await call(client, 'get_page');
    expect(compact).not.toContain('Headings:');
    const full = await call(client, 'get_page', { detail: 'full' });
    expect(full).toContain('Headings:\nh1 Order desk\n  h2 Open orders\n  h2 New order\n    h3 Customer');
    expect(full).toContain('table 1: 4 rows × 3 columns "Orders"; headers: Order | Customer | Total');
    expect(full).toMatch(/form 1: POST http:\/\/127\.0\.0\.1:\d+\/orders\/new; hidden inputs: csrf_token="••••", step="••••"/);
    expect(full).toMatch(/button "Place order" \{data-testid=place-order data-track=order-cta\}/);
    expect(full).toMatch(/textbox "Name" \{id=customer name=customer data-testid=customer-name\}/);
    expect(full).not.toContain('hidden-csrf-987654');

    // An action after the full get_page answers at the setting's level, as a whole snapshot (refs were renumbered).
    const ref = refOf(full, 'Name');
    const typed = await call(client, 'type', { ref, text: 'Choi' });
    expect(typed).toContain('<page_snapshot>');
    expect(typed).not.toContain('Headings:');
  } finally {
    await client.close();
  }
});

test('get_html returns the form around fields once, masked, and within the budget', async ({ openPanel }) => {
  const { client } = await connect(openPanel, '/detail.html');
  try {
    const page = await call(client, 'get_page');
    const name = refOf(page, 'Name');
    const pw = refOf(page, 'Password');
    const out = await call(client, 'get_html', { refs: [name, pw, 999], up: 2 });
    expect(out).toContain(`[${name}] up 2 → <form>`);
    expect(out).toContain('<form id="order-form" action="/orders/new" method="post" data-testid="order-form">');
    expect(out).toContain('<input type="hidden" name="csrf_token" value="••••">');
    expect(out).toContain('<input type="password" name="pw" value="••••">');
    expect(out).toMatch(new RegExp(`Same element as \\[${name}\\], shown once: \\[${pw}\\]`));
    expect(out).toMatch(/Not on the page any more[^\n]*\[999\]/);
    expect(out).not.toContain('hidden-csrf-987654');

    const main = await call(client, 'get_html', { refs: [name], up: 4, depth: 3 });
    expect(main).toContain('<!-- 4 more <li class="item"> -->');
    expect(main).toMatch(/<meta name="csrf-token" content="••••">|<main>/);
    const small = await call(client, 'get_html', { refs: [name], up: 4, depth: 10, max_chars: 600 });
    expect(small.length).toBeLessThan(1200);
    expect(small).toMatch(/shortened \(shown to depth \d\)/);
  } finally {
    await client.close();
  }
});

test('get_html and the full snapshot show credential values on a site the user opened up', async ({ openPanel }) => {
  const { client } = await connect(openPanel, '/detail.html', { rawRequestSites: '127.0.0.1', pageDetail: 'full' });
  try {
    const page = await call(client, 'get_page');
    expect(page).toContain('csrf_token="hidden-csrf-987654"');
    const out = await call(client, 'get_html', { refs: [refOf(page, 'Name')], up: 2 });
    expect(out).toContain('value="hidden-csrf-987654"');
  } finally {
    await client.close();
  }
});

test('page text includes frames of other sites in document order, skips hidden ones, and keeps to the site limit', async ({ openPanel }) => {
  const { client } = await connect(openPanel, '/xframe.html');
  try {
    let text = '';
    await expect.poll(async () => (text = await call(client, 'get_page_text')), { timeout: 10_000 }).toContain('Words inside the other site frame');
    const port = new URL(site.url).port;
    expect(text).toMatch(new RegExp(`Text of the host page[^]*\\[frame: http://frames\\.test:${port}\\]\\nWords inside the other site frame[^]*\\[frame: http://127\\.0\\.0\\.1:${port}\\]\\nSearch`));
    expect(text).not.toContain('Hidden frame text');
    expect(await call(client, 'search_text', { query: 'inside the other site' })).toContain('1 match');
    // Elements inside a cross-origin frame stay out of the snapshot (not clickable).
    expect(await call(client, 'get_page')).not.toContain('Inside button');
  } finally {
    await client.close();
  }
});

test('a frame on a site outside the limit is named but not read', async ({ openPanel }) => {
  const port = new URL(site.url).port;
  const { client } = await connect(openPanel, '/xframe.html', { siteLimit: { enabled: true, allow: `127.0.0.1:${port}` } });
  try {
    let text = '';
    await expect.poll(async () => (text = await call(client, 'get_page_text')), { timeout: 10_000 }).toContain('[frame: http://frames.test');
    expect(text).toContain(`[frame: http://frames.test:${port} — not read: outside the site limit]`);
    expect(text).not.toContain('Words inside the other site frame');
  } finally {
    await client.close();
  }
});

test('an action lists the toast and status text that came and went before its snapshot', async ({ openPanel }) => {
  const { client } = await connect(openPanel, '/toast.html');
  try {
    const page = await call(client, 'get_page');
    const out = await call(client, 'click', { ref: refOf(page, 'Save') });
    const section = /Shown briefly during this action:\n((?:- .*\n?)+)/.exec(out)?.[1] ?? '';
    expect(section).toMatch(/- "Saved your settings" \(visible 0\.[3-9] s\)/);
    expect(section).toContain('"Saving changes…"');
    expect(section).not.toContain('All changes kept');
    expect(out).toContain('All changes kept');
    // A plain read shows no such section, and the watch is gone once the action ended.
    expect(await call(client, 'get_page')).not.toContain('Shown briefly');
  } finally {
    await client.close();
  }
});

test('snapshot sizes at each detail level (for tuning)', async ({ openPanel }) => {
  const { client } = await connect(openPanel, '/detail.html');
  try {
    const sizes: string[] = [];
    for (const path of ['/detail.html', '/index.html', '/infinite.html', '/long.html']) {
      await call(client, 'navigate', { url: site.url + path });
      const row: number[] = [];
      for (const detail of ['compact', 'standard', 'full']) row.push((await call(client, 'get_page', { detail })).length);
      sizes.push(`${path}: compact ${row[0]}, standard ${row[1]}, full ${row[2]}`);
      expect(row[0]).toBeLessThanOrEqual(row[1]);
      expect(row[1]).toBeLessThanOrEqual(row[2]);
      // Only a page larger than every level shows all three apart.
      if (path === '/long.html') expect(row[0] < row[1] && row[1] < row[2]).toBe(true);
    }
    test.info().annotations.push({ type: 'snapshot sizes', description: sizes.join('; ') });
    console.log(`Snapshot sizes: ${sizes.join('; ')}`);
  } finally {
    await client.close();
  }
});
