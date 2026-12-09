import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expect, mockSettings, openSettings, test } from './fixtures';
import { startMockLLM, startSite } from './servers';

// Auto-allow in the real extension: the settings card, the bar across the panel, the record,
// and the same question as before for everything the rule does not cover.
let site: Awaited<ReturnType<typeof startSite>>;
let llm: Awaited<ReturnType<typeof startMockLLM>>;
let host: string;

test.beforeAll(async () => {
  site = await startSite();
  llm = await startMockLLM();
  host = new URL(site.url).host;
});
test.afterAll(() => {
  site.close();
  llm.close();
});

/** Switches auto-allow on in Settings for these sites, with the default kinds (save, send) unless told otherwise. */
async function switchOn(page: Page, sites: string, opts: { hours?: number; withDelete?: boolean; withUpload?: boolean } = {}) {
  await openSettings(page, 'autoallow');
  await page.getByTestId('auto-allow-sites').fill(sites);
  if (opts.withDelete) await page.getByTestId('auto-allow-kind-delete').check();
  if (opts.withUpload) await page.getByTestId('auto-allow-kind-upload').check();
  if (opts.hours) await page.getByTestId(`auto-allow-hours-${opts.hours}`).click();
  await page.getByTestId('auto-allow-start').click();
  await expect(page.getByTestId('auto-allow-bar')).toBeVisible();
}

/** Has the mock model press a button of the test page; resolves once the request is sent. */
async function press(page: Page, button: string, times = 1) {
  await page.getByTestId('tab-chat').click();
  await page.getByTestId('new-chat').click();
  await page.getByTestId('chat-input').fill(`scenario:press:${button}|${times}`);
  await page.getByTestId('send').click();
}

test('the card offers sites, kinds and hours; paying cannot be ticked, deleting starts off, and nothing is open-ended', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/autoallow', mockSettings(llm.url));
  await openSettings(page, 'autoallow');
  await expect(page.getByTestId('auto-allow-kind-save')).toBeChecked();
  await expect(page.getByTestId('auto-allow-kind-send')).toBeChecked();
  await expect(page.getByTestId('auto-allow-kind-delete')).not.toBeChecked();
  await expect(page.getByTestId('auto-allow-kind-upload')).not.toBeChecked();
  await expect(page.getByTestId('auto-allow-kind-pay')).toBeDisabled();
  await expect(page.getByTestId('auto-allow-kind-pay')).not.toBeChecked();
  await expect(page.locator('[data-testid^="auto-allow-hours-"]')).toHaveText(['1시간', '4시간', '8시간', '12시간']);
  await expect(page.getByTestId('auto-allow-bar')).toHaveCount(0);

  // No site, or an entry that names more than a site: not switched on.
  await page.getByTestId('auto-allow-start').click();
  await expect(page.getByTestId('auto-allow-error')).toContainText('사이트');
  await page.getByTestId('auto-allow-sites').fill('*.com');
  await page.getByTestId('auto-allow-start').click();
  await expect(page.getByTestId('auto-allow-error')).toContainText('*.com');
  await expect(page.getByTestId('auto-allow-bar')).toHaveCount(0);

  // The site in view goes in with one press.
  await page.getByTestId('auto-allow-sites').fill('');
  await page.getByTestId('auto-allow-add-page').click();
  await expect(page.getByTestId('auto-allow-sites')).toHaveValue(host);
  await page.getByTestId('auto-allow-hours-4').click();
  await page.getByTestId('auto-allow-start').click();
  await expect(page.getByTestId('auto-allow-on')).toContainText(host);
  await expect(page.getByTestId('auto-allow-left')).toContainText(/남은 시간 (4시간|3시간 \d+분)/);

  // The bar stays on every tab of the panel, and one press switches it off.
  await page.getByTestId('tab-chat').click();
  await expect(page.getByTestId('auto-allow-bar')).toBeVisible();
  await page.getByTestId('auto-allow-bar-stop').click();
  await expect(page.getByTestId('auto-allow-bar')).toHaveCount(0);
  expect(await page.evaluate(async () => (await chrome.storage.session.get('autoAllow')).autoAllow)).toBeUndefined();
});

test('a ticked kind on a listed site goes through unasked and is written down; the rest is asked as before', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/autoallow?token=abc123', mockSettings(llm.url));
  await switchOn(page, host);

  await press(page, 'Send message');
  await expect(page.getByTestId('msg-assistant').last()).toContainText('Auto-allowed without asking the user (rule:');
  await expect(page.getByTestId('msg-assistant').last()).toContainText(`${host} · publish/send · until`);
  await expect(target.locator('#sent')).toHaveText('1');
  await expect(page.getByTestId('confirm-bar')).toHaveCount(0);

  // Deleting is not ticked: asked, and a no is a no.
  await press(page, 'Delete post');
  await expect(page.getByTestId('confirm-bar')).toContainText('Delete post');
  await page.getByTestId('confirm-deny').click();
  await expect(page.getByTestId('send')).toBeVisible();
  await expect(target.locator('#deleted')).toHaveText('0');

  // Paying is never covered.
  await press(page, 'Pay now');
  await expect(page.getByTestId('confirm-bar')).toContainText('Pay now');
  await page.getByTestId('confirm-allow').click();
  await expect(page.getByTestId('msg-assistant').last()).toContainText('waited for the user');
  await expect(page.getByTestId('msg-assistant').last()).toContainText('never auto-allowed');
  await expect(target.locator('#paid')).toHaveText('1');

  // A form with a password field is asked about, whatever its button is called.
  await press(page, 'Send login');
  await expect(page.getByTestId('confirm-bar')).toContainText('Send login');
  await page.getByTestId('confirm-deny').click();
  await expect(page.getByTestId('send')).toBeVisible();
  await expect(target.locator('#logged')).toHaveText('0');

  // The record: only what went through unasked, with time, tab, address, button and kind.
  await page.getByTestId('auto-allow-bar-open').click();
  const rows = page.getByTestId('auto-allow-log-row');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Send message');
  await expect(rows.first()).toContainText('발행·전송');
  await expect(rows.first()).toContainText('Auto-allow test');
  await expect(rows.first()).toContainText(`${host}/autoallow`);
  await expect(rows.first()).not.toContainText('abc123');
  await expect(rows.first()).toContainText(/\d{1,2}:\d{2}:\d{2}/);
  await page.getByTestId('auto-allow-log-clear').click();
  await expect(rows).toHaveCount(0);
});

test('a file goes to a listed site unasked only when file upload is ticked', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/', mockSettings(llm.url));
  await openSettings(page, 'files');
  await page.getByTestId('folder-input').setInputFiles(join(import.meta.dirname, 'fixtures/folder'));
  await expect(page.getByTestId('folder-card')).toHaveCount(1);
  const upload = async () => {
    await page.getByTestId('tab-chat').click();
    await page.getByTestId('new-chat').click();
    await page.getByTestId('chat-input').fill('scenario:upload');
    await page.getByTestId('send').click();
  };

  // Not ticked: asked, as always.
  await switchOn(page, host);
  await upload();
  await expect(page.getByTestId('confirm-bar')).toContainText(`hello.txt → ${host}`);
  await page.getByTestId('confirm-deny').click();
  await expect(page.getByTestId('send')).toBeVisible();
  await expect(target.locator('#upname')).not.toHaveText(/hello\.txt/);

  // Ticked: the file goes without a question, and the record says so.
  await page.getByTestId('auto-allow-bar-stop').click();
  await switchOn(page, host, { withUpload: true });
  await upload();
  await expect(target.locator('#upname')).toHaveText(/hello\.txt/);
  await expect(page.getByTestId('confirm-bar')).toHaveCount(0);
  await page.getByTestId('auto-allow-bar-open').click();
  await expect(page.getByTestId('auto-allow-log-row')).toHaveCount(1);
  await expect(page.getByTestId('auto-allow-log-row').first()).toContainText('hello.txt');
  await expect(page.getByTestId('auto-allow-log-row').first()).toContainText('파일 올리기');
});

test('a site that is not listed is asked about as before', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/autoallow', mockSettings(llm.url));
  await switchOn(page, 'blog.naver.com\n*.tistory.com');
  await press(page, 'Send message');
  await expect(page.getByTestId('confirm-bar')).toContainText('Send message');
  await expect(target.locator('#sent')).toHaveText('0');
  await page.getByTestId('confirm-allow').click();
  await expect(page.getByTestId('msg-assistant').last()).toContainText('not for this site');
  await expect(target.locator('#sent')).toHaveText('1');
  await openSettings(page, 'autoallow');
  await expect(page.getByTestId('auto-allow-log-row')).toHaveCount(0);
});

test('the same button pressed more than ten times within a minute switches auto-allow off and waits', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/autoallow', { ...mockSettings(llm.url), stepLimit: 30 });
  await switchOn(page, host);
  await press(page, 'Send message', 12);
  await expect(page.getByTestId('confirm-bar')).toContainText('Send message', { timeout: 60_000 });
  await expect(target.locator('#sent')).toHaveText('10');
  await expect(page.getByTestId('auto-allow-bar')).toHaveCount(0);
  await expect(page.getByTestId('auto-allow-ended')).toContainText('10번');
  await page.getByTestId('confirm-deny').click();
  await expect(page.getByTestId('send')).toBeVisible();
  await expect(target.locator('#sent')).toHaveText('10');
  await page.getByTestId('auto-allow-ended-close').click();
  await expect(page.getByTestId('auto-allow-ended')).toHaveCount(0);
});

test('it switches itself off when its time is over', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/autoallow', mockSettings(llm.url));
  await switchOn(page, host, { hours: 1 });
  // The same rule with three seconds left, as it will stand an hour from now.
  await page.evaluate(async () => {
    const { autoAllow } = await chrome.storage.session.get('autoAllow');
    const until = Date.now() + 3000;
    await chrome.storage.session.set({ autoAllow: { ...autoAllow, startedAt: until - 3_600_000, until } });
  });
  await expect(page.getByTestId('auto-allow-left')).toContainText(/[123]초/);
  await expect(page.getByTestId('auto-allow-ended')).toContainText('시간이 지나', { timeout: 10_000 });
  await expect(page.getByTestId('auto-allow-bar')).toHaveCount(0);
  expect(await page.evaluate(async () => (await chrome.storage.session.get('autoAllow')).autoAllow)).toBeUndefined();
  await press(page, 'Send message');
  await expect(page.getByTestId('confirm-bar')).toContainText('Send message');
  await page.getByTestId('confirm-deny').click();
  await expect(target.locator('#sent')).toHaveText('0');
});

test('a rule written into storage that the card could not have made is not taken', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/autoallow', mockSettings(llm.url));
  await page.evaluate(async (h) => {
    const now = Date.now();
    await chrome.storage.session.set({ autoAllow: { sites: [h], kinds: ['save', 'send', 'delete', 'pay'], startedAt: now, until: now + 3_600_000 } });
    await chrome.storage.session.set({ autoAllow: { sites: [h], kinds: ['send'], startedAt: now, until: now + 999 * 3_600_000 } });
  }, host);
  await expect(page.getByTestId('auto-allow-bar')).toHaveCount(0);
  await press(page, 'Send message');
  await expect(page.getByTestId('confirm-bar')).toContainText('Send message');
  await page.getByTestId('confirm-deny').click();
  await expect(target.locator('#sent')).toHaveText('0');
});

const BRIDGE = join(import.meta.dirname, '../../mcp-bridge/src/index.ts');

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}

type Content = { type: string; text?: string }[];
const textOf = (r: { content?: unknown }) => ((r.content as Content)[0]?.text ?? '') as string;

test('an MCP client reads in the result whether it was auto-allowed or waited, and has no tool to switch the rule', async ({ openPanel }) => {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const { page, target } = await openPanel(site.url + '/autoallow', { bridge: { enabled: true, port, token } });
  const transport = new StdioClientTransport({ command: process.execPath, args: [BRIDGE], env: { ...getDefaultEnvironment(), PALINURUS_TOKEN: token, PALINURUS_PORT: String(port) }, stderr: 'pipe' });
  const client = new Client({ name: 'claude-code', version: '1.0.0' });
  await client.connect(transport);
  try {
    await expect(page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
    await expect.poll(async () => (await client.listTools()).tools.length, { timeout: 10_000 }).toBeGreaterThan(5);
    const tools = (await client.listTools()).tools;
    expect(tools.filter((t) => /auto.?allow|always.?allow|allow.?rule/i.test(t.name + JSON.stringify(t.inputSchema))).map((t) => t.name)).toEqual([]);
    expect(client.getInstructions()).toContain('Only the user can switch such a rule on or off');

    await switchOn(page, host);
    const snap = textOf(await client.callTool({ name: 'get_page', arguments: {} }));
    const ref = (name: string) => Number(new RegExp(`\\[(\\d+)\\] button "${name}"`).exec(snap)?.[1]);

    const sent = await client.callTool({ name: 'click', arguments: { ref: ref('Send message') } });
    expect(sent.isError).toBeUndefined();
    expect(textOf(sent)).toContain(`Auto-allowed without asking the user (rule: ${host} · publish/send · until`);
    await expect(target.locator('#sent')).toHaveText('1');
    await expect(page.getByTestId('bridge-confirm-bar')).toHaveCount(0);

    // Paying still waits for the person at the panel, and the result says that it did.
    const paying = client.callTool({ name: 'click', arguments: { ref: ref('Pay now') } });
    await expect(page.getByTestId('bridge-confirm-bar')).toContainText('Pay now');
    await expect(target.locator('#paid')).toHaveText('0');
    await page.getByTestId('bridge-confirm-allow').click();
    const paid = await paying;
    expect(textOf(paid)).toContain("waited for the user's confirmation");
    expect(textOf(paid)).toContain('never auto-allowed');

    // The record names the client that pressed.
    await openSettings(page, 'autoallow');
    await expect(page.getByTestId('auto-allow-log-row')).toHaveCount(1);
    await expect(page.getByTestId('auto-allow-log-row').first()).toContainText('Claude Code');
  } finally {
    await client.close();
  }
});
