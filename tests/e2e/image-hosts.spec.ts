import { randomBytes } from 'node:crypto';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { expect, test, type Panel } from './fixtures';
import { freePort, mcpClient, textOf } from './mcp-client';
import { startSite } from './servers';

// view_images and the addresses a page chooses for its images: private-network hosts (in their
// spellings, behind a public name, at the end of a redirect) are not fetched for a page on another
// host, and the site limit applies to the image's own address, also for bytes the tab already has.
// The page is on rebind.example.com, a public name that answers 127.0.0.1 (see fixtures.ts).

let site: Awaited<ReturnType<typeof startSite>>;
test.beforeAll(async () => {
  site = await startSite();
});
test.afterAll(() => site.close());

const port = () => new URL(site.url).port;
const pageUrl = () => `http://rebind.example.com:${port()}/images-private.html`;

async function connect(openPanel: (url: string, settings?: object) => Promise<Panel>, settings: object = {}): Promise<Client> {
  const bridgePort = await freePort();
  const token = randomBytes(32).toString('hex');
  const panel = await openPanel(pageUrl(), { ...settings, bridge: { enabled: true, port: bridgePort, token } });
  const client = await mcpClient('claude-code', bridgePort, token);
  await expect(panel.page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
  return client;
}

const call = async (client: Client, name: string, args: Record<string, unknown> = {}) => textOf(await client.callTool({ name, arguments: args }));
const hits = (path: string) => site.log.filter((r) => r.path === path);

/** The view_images line of the image with this alt text. */
async function viewByAlt(client: Client, alts: string[]): Promise<Map<string, string>> {
  // Load the page through the tool, so its requests are recorded.
  await call(client, 'navigate', { url: pageUrl() });
  const list = await call(client, 'list_images', {});
  const ids = alts.map((alt) => new RegExp(`^(i\\d+) .*"${alt}"`, 'm').exec(list)?.[1] ?? '');
  expect(ids.every(Boolean), list).toBe(true);
  const text = await call(client, 'view_images', { ids });
  return new Map(alts.map((alt, i) => [alt, text.split('\n').find((l) => l.startsWith(`${ids[i]} → `)) ?? '']));
}

test('view_images fetches no private-network host for a public page, however it is reached', async ({ openPanel }) => {
  const client = await connect(openPanel);
  try {
    const alts = ['Same host', 'Loopback', 'Localhost with a dot', 'Decimal loopback', 'Public name, private address', 'Redirect to loopback', 'Redirect on the same host', 'Shown from another site'];
    const lines = await viewByAlt(client, alts);
    const privateNote = /\(not loaded: .*on a private-network address, fetched only for a page on that same host\)$/;

    for (const alt of ['Loopback', 'Localhost with a dot', 'Decimal loopback', 'Public name, private address', 'Shown from another site']) expect.soft(lines.get(alt), alt).toMatch(privateNote);
    expect(lines.get('Redirect to loopback')).toMatch(/\(not loaded: it redirects, and the new address is on a private-network address/);

    // Refused by name: nothing was sent. The public name was asked once and its answer withheld.
    for (const path of ['/img/94x94.png', '/img/95x95.png', '/img/96x96.png', '/img/99x99.png']) expect(hits(path), path).toHaveLength(0);
    expect(hits('/img/98x98.png').every((r) => r.headers.cookie === undefined)).toBe(true);

    // The page's own host, also through a redirect on it.
    expect(lines.get('Same host')).toMatch(/\/img\/93x93\.png$/);
    expect(lines.get('Redirect on the same host')).not.toMatch(/not loaded/);
    expect(hits('/img/100x100.png')).toHaveLength(1);
  } finally {
    await client.close();
  }
});

test('view_images keeps to the site limit for an image the page itself loaded from another site', async ({ openPanel }) => {
  const client = await connect(openPanel, { siteLimit: { enabled: true, allow: `rebind.example.com:${port()}` } });
  try {
    const before = hits('/img/64x64.png').length;
    const lines = await viewByAlt(client, ['Shown from another site', 'Same host']);
    expect(lines.get('Shown from another site')).toMatch(/\(not loaded: outside the allowed sites \(cdn\.test:\d+ is not one of the allowed sites\)\)$/);
    expect(lines.get('Same host')).not.toMatch(/not loaded/);
    // Only the page's own loads (the panel opening it, and navigate) reached the other site.
    expect(hits('/img/64x64.png').length - before).toBeLessThanOrEqual(1);
  } finally {
    await client.close();
  }
});
