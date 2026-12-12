import { randomBytes } from 'node:crypto';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { expect, test, type Panel } from './fixtures';
import { freePort, mcpClient, textOf } from './mcp-client';
import { startSite } from './servers';

// The site limit before a press, called the way an MCP client calls the tools: Enter in a field
// whose form sends to another site, a jump menu, Enter in a field inside a frame of another
// (allowed) site whose form sends elsewhere, and a script that leaves the sites a moment later.
// allowed.test, frames.test and other.test all reach the same local server (see fixtures.ts).

let site: Awaited<ReturnType<typeof startSite>>;
test.beforeAll(async () => {
  site = await startSite();
});
test.afterAll(() => site.close());

const port = () => new URL(site.url).port;
const pageUrl = () => `http://allowed.test:${port()}/site-press.html`;

async function connect(openPanel: (url: string, settings?: object) => Promise<Panel>): Promise<{ panel: Panel; client: Client }> {
  const bridgePort = await freePort();
  const token = randomBytes(32).toString('hex');
  const siteLimit = { enabled: true, allow: `allowed.test:${port()}\nframes.test:${port()}` };
  const panel = await openPanel(pageUrl(), { bridge: { enabled: true, port: bridgePort, token }, siteLimit });
  const client = await mcpClient('claude-code', bridgePort, token);
  await expect(panel.page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
  return { panel, client };
}

const refOf = (snapshot: string, name: string): number => {
  const m = new RegExp(`\\[(\\d+)\\][^\\n]*"${name}"`).exec(snapshot);
  if (!m) throw new Error(`no ref for "${name}" in:\n${snapshot}`);
  return Number(m[1]);
};

const hits = (path: string) => site.log.filter((r) => r.path === path).length;

test('Enter in a field and a jump menu are refused before anything reaches another site', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel);
  try {
    const page = textOf(await client.callTool({ name: 'get_page', arguments: {} }));
    const before = { collect: hits('/collect'), landing: hits('/site-press-landing.html') };

    const typed = await client.callTool({ name: 'type', arguments: { ref: refOf(page, 'Query'), text: 'hello', submit: true } });
    expect(typed.isError).toBe(true);
    expect(textOf(typed)).toMatch(/^Not typed: Enter in \[\d+\] would send the form to http:\/\/other\.test:\d+\/collect/);
    await expect(panel.target.locator('input[name=q]')).toHaveValue('');

    const chosen = await client.callTool({ name: 'select_option', arguments: { ref: refOf(page, 'Jump to'), option: 'Partner site' } });
    expect(chosen.isError).toBe(true);
    expect(textOf(chosen)).toMatch(/^Not selected: choosing "Partner site" in \[\d+\] would open http:\/\/other\.test:\d+\/site-press-landing\.html/);

    // Give a press that got through the time to arrive.
    await panel.target.waitForTimeout(800);
    expect(hits('/collect')).toBe(before.collect);
    expect(hits('/site-press-landing.html')).toBe(before.landing);
    expect(panel.target.url()).toBe(pageUrl());

    // A form of the allowed site still sends.
    const local = await client.callTool({ name: 'type', arguments: { ref: refOf(page, 'Local query'), text: 'ok', submit: true } });
    expect(local.isError).toBeFalsy();
    await expect(panel.target).toHaveURL(/allowed\.test:\d+\/site-press\.html\?lq=ok/);
  } finally {
    await client.close();
  }
});

test('Enter in a field of another site’s frame is refused when that frame’s form sends outside the limit', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel);
  try {
    const field = panel.target.frameLocator('#xf').locator('input[name=code]');
    await field.fill('1234');
    await field.focus();
    const before = hits('/collect');
    const pressed = await client.callTool({ name: 'press_key', arguments: { key: 'Enter' } });
    expect(pressed.isError).toBe(true);
    expect(textOf(pressed)).toMatch(/^Not pressed: Enter would send the form to http:\/\/other\.test:\d+\/collect/);
    await panel.target.waitForTimeout(800);
    expect(hits('/collect')).toBe(before);
  } finally {
    await client.close();
  }
});

test('a script that leaves the sites after the press is caught, and the page it went to is never returned', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel);
  try {
    const page = textOf(await client.callTool({ name: 'get_page', arguments: {} }));
    const clicked = await client.callTool({ name: 'click', arguments: { ref: refOf(page, 'Open later') } });
    const waited = await client.callTool({ name: 'wait', arguments: { seconds: 3 } });
    const texts = [textOf(clicked), textOf(waited)];
    for (const t of texts) expect(t).not.toContain('LANDING-SECRET-TEXT');
    expect(texts.some((t) => /^Stopped: the page went to http:\/\/other\.test:\d+\/site-press-landing\.html, outside the allowed sites/.test(t))).toBe(true);
    // It was sent back to the allowed site.
    await expect(panel.target).toHaveURL(/allowed\.test:\d+\/site-press\.html/);
  } finally {
    await client.close();
  }
});
