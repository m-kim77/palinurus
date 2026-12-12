import { randomBytes } from 'node:crypto';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { expect, mockSettings, test, type Panel } from './fixtures';
import { freePort, mcpClient, textOf } from './mcp-client';
import { startMockLLM, startSite } from './servers';

// CAPTCHAs are the user's alone: no picture of one reaches a model (screenshot, the picture after an
// action, view_images), the answer the user types is kept nowhere, and the card a page can trigger
// names the real site, is never offered for secret-looking fields, and types only where it was found.

let site: Awaited<ReturnType<typeof startSite>>;
let llm: Awaited<ReturnType<typeof startMockLLM>>;
test.beforeAll(async () => {
  site = await startSite();
  llm = await startMockLLM();
});
test.afterAll(() => {
  site.close();
  llm.close();
});

const TOOL_PICTURE = '(Screenshot of the current page attached for the previous tool result.)';
const WITHHELD = /No picture given: a CAPTCHA \(image CAPTCHA\) is shown on this page and is waiting for the user/;

async function connect(openPanel: (url: string, settings?: object) => Promise<Panel>, path: string): Promise<{ panel: Panel; client: Client }> {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const panel = await openPanel(site.url + path, { bridge: { enabled: true, port, token } });
  const client = await mcpClient('claude-code', port, token);
  await expect(panel.page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
  return { panel, client };
}

const call = (client: Client, name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });

/** Everything the extension keeps in Chrome's storage, as one string. */
const stored = (panel: Panel) => panel.page.evaluate(async () => JSON.stringify([await chrome.storage.session.get(null), await chrome.storage.local.get(null)]));

test('in the chat: no CAPTCHA picture goes to the model, and the answer the user typed is kept nowhere', async ({ openPanel }) => {
  const panel = await openPanel(`${site.url}/steps.html`, mockSettings(llm.url, { vision: true }));
  const { page, target } = panel;
  const before = llm.requests.length;
  await page.getByTestId('tab-chat').click();
  await page.getByTestId('new-chat').click();
  await page.getByTestId('chat-input').fill('scenario:captcha');
  await page.getByTestId('send').click();

  const card = page.getByTestId('captcha-card');
  await expect(card).toBeVisible({ timeout: 15_000 });
  // The real site, and the card's own words about what the page wrote.
  await expect.soft(page.getByTestId('captcha-origin')).toHaveText(new URL(site.url).origin, { timeout: 2000 });
  await expect.soft(page.getByTestId('captcha-from-page')).toContainText(/come from the page itself|페이지가 보여 주는 것/, { timeout: 2000 });
  await page.getByTestId('captcha-answer').fill('ZZ9Q');
  await page.getByTestId('captcha-type').click();
  await expect(target.locator('#captcha_code')).toHaveValue('ZZ9Q');
  await page.getByTestId('captcha-skip').click();

  await expect(page.getByTestId('msg-assistant').last()).toContainText('captcha scenario done', { timeout: 20_000 });
  const sent = llm.requests.slice(before).map((r) => JSON.stringify(r.body));
  // No picture went with a tool result: neither after the navigation nor from the screenshot tool.
  for (const body of sent) expect.soft(body).not.toContain(TOOL_PICTURE);
  expect.soft(sent.some((b) => WITHHELD.test(b))).toBe(true);
  for (const body of sent) expect.soft(body).not.toContain('ZZ9Q');

  // The chat is stored (debounced) once the run is over: the answer is in none of it.
  await page.waitForTimeout(800);
  expect(await stored(panel)).not.toContain('ZZ9Q');
  expect(await page.evaluate(() => JSON.stringify((window as unknown as { __bpHistory?: unknown }).__bpHistory ?? []))).not.toContain('ZZ9Q');
});

test('over MCP: screenshot and view_images give no picture while a CAPTCHA is waiting for the user', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel, '/steps.html');
  try {
    const pending = call(client, 'navigate', { url: `${site.url}/captcha-plain.html` });
    await expect(panel.page.getByTestId('bridge-captcha-card')).toBeVisible({ timeout: 15_000 });
    await panel.page.getByTestId('bridge-captcha-skip').click();
    expect(textOf(await pending)).toContain('the user chose Skip');

    const shot = await call(client, 'screenshot');
    expect(textOf(shot)).toMatch(WITHHELD);
    expect((shot.content as { type: string }[]).some((c) => c.type === 'image')).toBe(false);

    const list = textOf(await call(client, 'list_images'));
    const id = /^(i\d+) /m.exec(list)?.[1];
    expect(id, list).toBeTruthy();
    const viewed = await call(client, 'view_images', { ids: [id] });
    expect(textOf(viewed)).toMatch(WITHHELD);
    expect((viewed.content as { type: string }[]).some((c) => c.type === 'image')).toBe(false);
  } finally {
    await client.close();
  }
});

test('a page that dresses a password, code or card field up as a CAPTCHA gets no card', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel, '/steps.html');
  try {
    const out = textOf(await call(client, 'navigate', { url: `${site.url}/captcha-phish.html` }));
    expect(out).not.toContain('A CAPTCHA (');
    await expect(panel.page.getByTestId('bridge-captcha-card')).toHaveCount(0);
  } finally {
    await client.close();
  }
});

test('the answer is not typed when the field was replaced or the page navigated since the check was found', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel, '/steps.html');
  const { page, target } = panel;
  try {
    const pending = call(client, 'navigate', { url: `${site.url}/captcha-plain.html` });
    const card = page.getByTestId('bridge-captcha-card');
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect.soft(page.getByTestId('bridge-captcha-origin')).toHaveText(new URL(site.url).origin, { timeout: 2000 });

    // The page swaps the field for another one.
    await target.evaluate(() => {
      const fresh = document.createElement('input');
      fresh.id = 'captcha_code';
      fresh.name = 'captcha_code';
      document.getElementById('captcha_code')!.replaceWith(fresh);
    });
    // The wait looks at the page again meanwhile (once a second): the answer must still go nowhere else.
    await page.waitForTimeout(1500);
    await page.getByTestId('bridge-captcha-answer').fill('W7K2');
    await page.getByTestId('bridge-captcha-type').click();
    await expect.soft(page.getByTestId('bridge-captcha-changed')).toBeVisible({ timeout: 2000 });
    await expect.soft(target.locator('#captcha_code')).toHaveValue('', { timeout: 2000 });

    // A new document with the same CAPTCHA: still not the one it was found on.
    await target.reload();
    await expect(target.locator('#captcha_code')).toBeVisible();
    await page.waitForTimeout(1500);
    await page.getByTestId('bridge-captcha-answer').fill('');
    await page.getByTestId('bridge-captcha-answer').fill('W7K2');
    // A new answer clears the last note.
    await expect(page.getByTestId('bridge-captcha-changed')).toHaveCount(0);
    await page.getByTestId('bridge-captcha-type').click();
    await expect.soft(page.getByTestId('bridge-captcha-changed')).toBeVisible({ timeout: 2000 });
    await expect(target.locator('#captcha_code')).toHaveValue('');

    await page.getByTestId('bridge-captcha-skip').click();
    expect(textOf(await pending)).not.toContain('W7K2');
  } finally {
    await client.close();
  }
});
