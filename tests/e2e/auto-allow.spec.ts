import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expect, mockSettings, openSettings, test } from './fixtures';
import { startMockLLM, startSite } from './servers';

// The autonomy levels in the real extension: the slider, the record, the bar when it falls back,
// and the same question as before for everything the level does not cover.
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

/** Picks a level in Settings; the loosest one is confirmed a second time. */
async function pickLevel(page: Page, level: 'low' | 'mid' | 'high') {
  await openSettings(page, 'autoallow');
  await page.getByTestId(`autonomy-${level}`).click();
  if (level === 'high') await page.getByTestId('autonomy-high-confirm').click();
  await expect(page.getByTestId(`autonomy-${level}`)).toBeChecked();
}

/** Opens the record of what was done without asking. */
async function openLog(page: Page) {
  await openSettings(page, 'autoallow');
  const fold = page.getByTestId('auto-allow-log-fold');
  if ((await fold.getAttribute('open')) === null) await fold.locator('summary').click();
}

/** Has the mock model press a button of the test page; resolves once the request is sent. */
async function press(page: Page, button: string, times = 1) {
  await page.getByTestId('tab-chat').click();
  await page.getByTestId('new-chat').click();
  await page.getByTestId('chat-input').fill(`scenario:press:${button}|${times}`);
  await page.getByTestId('send').click();
}

test('the levels start at asking every time, take effect when picked, and the loosest asks a second time', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/autoallow', mockSettings(llm.url));
  const stored = () => page.evaluate(async () => (await chrome.storage.local.get('autonomy')).autonomy);
  await openSettings(page, 'autoallow');
  await expect(page.getByTestId('autonomy-low')).toBeChecked();
  await expect(page.getByTestId('autonomy-unasked')).toContainText('없음');
  await expect(page.getByTestId('autonomy-asked')).toContainText('결제·구매');
  // No site list, no hours.
  await expect(page.getByTestId('auto-allow-sites')).toHaveCount(0);

  await page.getByTestId('autonomy-mid').click();
  await expect(page.getByTestId('autonomy-mid')).toBeChecked();
  await expect.poll(stored).toBe('mid');
  await expect(page.getByTestId('autonomy-unasked')).toContainText('승인·적용');
  await expect(page.getByTestId('autonomy-unasked')).toContainText('파일 올리기');
  await expect(page.getByTestId('autonomy-asked')).toContainText('발행·전송');

  // The loosest level waits for a second press, and can be left as it was.
  await page.getByTestId('autonomy-high').click();
  await expect(page.getByTestId('autonomy-high-warning')).toBeVisible();
  await page.getByTestId('autonomy-high-keep').click();
  await expect(page.getByTestId('autonomy-mid')).toBeChecked();
  expect(await stored()).toBe('mid');
  await page.getByTestId('autonomy-high').click();
  await page.getByTestId('autonomy-high-confirm').click();
  await expect(page.getByTestId('autonomy-high')).toBeChecked();
  await expect.poll(stored).toBe('high');
  await expect(page.getByTestId('autonomy-unasked')).toContainText('삭제');
  await expect(page.getByTestId('autonomy-asked')).toHaveText('결제·구매계정·본인인증');
  await page.getByTestId('settings-back').click();
  await expect(page.getByTestId('settings-group-safety')).toContainText('결제·계정만 묻기');
});

test('at the lowest level every risky button is asked about', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/autoallow', mockSettings(llm.url));
  await press(page, 'Approve comment');
  await expect(page.getByTestId('confirm-bar')).toContainText('Approve comment');
  await page.getByTestId('confirm-deny').click();
  await expect(page.getByTestId('send')).toBeVisible();
  await expect(target.locator('#approved')).toHaveText('0');
});

test('at the middle level approving goes through unasked; sending and deleting are asked about', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/autoallow', mockSettings(llm.url));
  await pickLevel(page, 'mid');

  await press(page, 'Approve comment');
  await expect(page.getByTestId('msg-assistant').last()).toContainText('Auto-allowed without asking the user (rule: medium autonomy · save/apply)');
  await expect(target.locator('#approved')).toHaveText('1');

  await press(page, 'Send message');
  await expect(page.getByTestId('confirm-bar')).toContainText('Send message');
  await page.getByTestId('confirm-allow').click();
  await expect(page.getByTestId('msg-assistant').last()).toContainText('asks before this kind of action');
  await expect(target.locator('#sent')).toHaveText('1');
});

test('at the highest level sending and deleting go through unasked on any site, and are written down; paying and passwords are still asked', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/autoallow?token=abc123', mockSettings(llm.url));
  await pickLevel(page, 'high');

  await press(page, 'Send message');
  await expect(page.getByTestId('msg-assistant').last()).toContainText('Auto-allowed without asking the user (rule: high autonomy · publish/send)');
  await expect(target.locator('#sent')).toHaveText('1');
  await expect(page.getByTestId('confirm-bar')).toHaveCount(0);

  await press(page, 'Delete post');
  await expect(page.getByTestId('msg-assistant').last()).toContainText('Auto-allowed');
  await expect(target.locator('#deleted')).toHaveText('1');

  // Paying is not covered at this level.
  await press(page, 'Pay now');
  await expect(page.getByTestId('confirm-bar')).toContainText('Pay now');
  await page.getByTestId('confirm-allow').click();
  await expect(page.getByTestId('msg-assistant').last()).toContainText('waited for the user');
  await expect(page.getByTestId('msg-assistant').last()).toContainText('permission level asks before this kind of action');
  await expect(target.locator('#paid')).toHaveText('1');

  // A form with a password field is asked about, whatever its button is called.
  await press(page, 'Send login');
  await expect(page.getByTestId('confirm-bar')).toContainText('Send login');
  await page.getByTestId('confirm-deny').click();
  await expect(page.getByTestId('send')).toBeVisible();
  await expect(target.locator('#logged')).toHaveText('0');

  // The record: only what went through unasked, with time, tab, address, button, kind and level.
  await openLog(page);
  const rows = page.getByTestId('auto-allow-log-row');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('Delete post');
  await expect(rows.nth(1)).toContainText('Send message');
  await expect(rows.nth(1)).toContainText('발행·전송');
  await expect(rows.nth(1)).toContainText('Auto-allow test');
  await expect(rows.nth(1)).toContainText(`${host}/autoallow`);
  await expect(rows.nth(1)).toContainText('결제·계정만 묻기');
  await expect(rows.nth(1)).not.toContainText('abc123');
  await page.getByTestId('auto-allow-log-clear').click();
  await expect(rows).toHaveCount(0);
});

test('a file goes to the page unasked from the middle level up', async ({ openPanel }) => {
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

  // Lowest level: asked, as always.
  await upload();
  await expect(page.getByTestId('confirm-bar')).toContainText(`hello.txt → ${host}`);
  await page.getByTestId('confirm-deny').click();
  await expect(page.getByTestId('send')).toBeVisible();
  await expect(target.locator('#upname')).not.toHaveText(/hello\.txt/);

  await pickLevel(page, 'mid');
  await upload();
  await expect(target.locator('#upname')).toHaveText(/hello\.txt/);
  await expect(page.getByTestId('confirm-bar')).toHaveCount(0);
  await openLog(page);
  await expect(page.getByTestId('auto-allow-log-row')).toHaveCount(1);
  await expect(page.getByTestId('auto-allow-log-row').first()).toContainText('hello.txt');
  await expect(page.getByTestId('auto-allow-log-row').first()).toContainText('파일 올리기');
});

test('the same button pressed more than ten times within a minute goes back to asking every time', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/autoallow', { ...mockSettings(llm.url), stepLimit: 30 });
  await pickLevel(page, 'high');
  await press(page, 'Send message', 12);
  await expect(page.getByTestId('confirm-bar')).toContainText('Send message', { timeout: 60_000 });
  await expect(target.locator('#sent')).toHaveText('10');
  await expect(page.getByTestId('auto-allow-ended')).toContainText('10번');
  await page.getByTestId('confirm-deny').click();
  await expect(page.getByTestId('send')).toBeVisible();
  await expect(target.locator('#sent')).toHaveText('10');
  expect(await page.evaluate(async () => (await chrome.storage.local.get('autonomy')).autonomy)).toBe('low');
  await page.getByTestId('auto-allow-ended-close').click();
  await expect(page.getByTestId('auto-allow-ended')).toHaveCount(0);
});

test('a level written into storage that the slider could not have made is not taken', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/autoallow', mockSettings(llm.url));
  await page.evaluate(async () => chrome.storage.local.set({ autonomy: 'everything' }));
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

test('an MCP client reads in the result whether it was auto-allowed or waited, and has no tool to change the level', async ({ openPanel }) => {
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
    expect(client.getInstructions()).toContain('Only the user can change the level and the rules');

    await pickLevel(page, 'high');
    const snap = textOf(await client.callTool({ name: 'get_page', arguments: {} }));
    const ref = (name: string) => Number(new RegExp(`\\[(\\d+)\\] button "${name}"`).exec(snap)?.[1]);

    const sent = await client.callTool({ name: 'click', arguments: { ref: ref('Send message') } });
    expect(sent.isError).toBeUndefined();
    expect(textOf(sent)).toContain('Auto-allowed without asking the user (rule: high autonomy · publish/send)');
    await expect(target.locator('#sent')).toHaveText('1');
    await expect(page.getByTestId('bridge-confirm-bar')).toHaveCount(0);

    // Paying still waits for the person at the panel, and the result says that it did.
    const paying = client.callTool({ name: 'click', arguments: { ref: ref('Pay now') } });
    await expect(page.getByTestId('bridge-confirm-bar')).toContainText('Pay now');
    await expect(target.locator('#paid')).toHaveText('0');
    // A short button name: the MCP bar offers a rule for it too.
    await expect(page.getByTestId('bridge-confirm-allow-rule')).toContainText(new URL(target.url()).hostname);
    await page.getByTestId('bridge-confirm-allow').click();
    const paid = await paying;
    expect(textOf(paid)).toContain("waited for the user's confirmation");
    expect(textOf(paid)).toContain('permission level asks before this kind of action');

    // The record names the client that pressed.
    await openLog(page);
    await expect(page.getByTestId('auto-allow-log-row')).toHaveCount(1);
    await expect(page.getByTestId('auto-allow-log-row').first()).toContainText('Claude Code');
  } finally {
    await client.close();
  }
});
