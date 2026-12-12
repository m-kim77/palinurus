import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { expect, test, type Panel } from './fixtures';
import { freePort, mcpClient, textOf } from './mcp-client';
import { startSite } from './servers';

// run_steps, fill_form, ask_page and the CAPTCHA notice, called the way an MCP client calls them:
// through a real bridge and the real side panel.

let site: Awaited<ReturnType<typeof startSite>>;
let reader: Awaited<ReturnType<typeof startReaderStub>>;
test.beforeAll(async () => {
  site = await startSite();
  reader = await startReaderStub();
});
test.afterAll(async () => {
  await site.close();
  reader.close();
});

const FACT = 'The membership fee for next year is 42 euros per person.';
const INVENTED = 'Members also get a free umbrella.';

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data));
  });
}

/** An OpenAI-compatible reader: finds the fee when its chunk holds it, and adds a quote that is not on the page. */
async function startReaderStub() {
  const calls: { tools: unknown; text: string }[] = [];
  const server = createServer(async (req, res) => {
    const json = (status: number, body: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    if (path === '/v1/models') return json(200, { data: [{ id: 'stub-reader' }] });
    if (path !== '/v1/chat/completions') return json(404, { error: 'not found' });
    const body = JSON.parse(await readBody(req));
    const user = String(body.messages.find((m: { role: string }) => m.role === 'user')?.content ?? '');
    calls.push({ tools: body.tools, text: user });
    // Only the page text counts: the question itself names the fee.
    const found = user.slice(user.indexOf('<page_text')).includes('membership fee');
    const reply = found
      ? { found: true, answer: '42 euros per person.', quotes: [FACT, INVENTED], read_fully: [] }
      : { found: false, answer: '', quotes: [], read_fully: [] };
    json(200, { choices: [{ message: { role: 'assistant', content: JSON.stringify(reply) } }], usage: { prompt_tokens: 900, completion_tokens: 30 } });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return { url, calls, close: () => server.close() };
}

async function connect(openPanel: (url: string, settings?: object) => Promise<Panel>, path: string, settings: object = {}): Promise<{ panel: Panel; client: Client }> {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const panel = await openPanel(site.url + path, { ...settings, bridge: { enabled: true, port, token } });
  const client = await mcpClient('claude-code', port, token);
  await expect(panel.page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
  return { panel, client };
}

const call = async (client: Client, name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });
const text = async (client: Client, name: string, args: Record<string, unknown> = {}) => textOf(await call(client, name, args));
const refOf = (snap: string, name: string) => Number(new RegExp(`\\[(\\d+)\\][^\\n]*"${name}`).exec(snap)?.[1]);

test('run_steps fills and clicks in one call, and asks about the risky step once per run: allowed, then declined', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel, '/steps.html');
  const { page, target } = panel;
  try {
    const snap = await text(client, 'get_page');
    const name = refOf(snap, 'Name');
    const preview = refOf(snap, 'Preview');
    const send = refOf(snap, 'Send order');

    // Allowed: the bar names the step, and the run goes on to the end.
    const allowed = call(client, 'run_steps', {
      steps: [
        { tool: 'type', ref: name, text: 'Kim' },
        { tool: 'click', ref: preview },
        { tool: 'click', ref: send },
      ],
    });
    await expect(page.getByTestId('bridge-confirm-bar')).toContainText('Send order (step 3 of 3 of run_steps)');
    await page.getByTestId('bridge-confirm-allow').click();
    const ok = await allowed;
    expect(ok.isError).toBeUndefined();
    const okText = textOf(ok);
    expect(okText).toContain('run_steps: all 3 steps done.');
    expect(okText.match(/<page_snapshot>|<page_changes>/g)).toHaveLength(1);
    await expect(target.locator('#status')).toHaveText('Preview: Kim');
    await expect(target.locator('#sent')).toHaveText('1');

    // Declined: the risky step is asked about again, nothing after it runs, and the client is told not to retry.
    const again = await text(client, 'get_page');
    const declined = call(client, 'run_steps', {
      steps: [
        { tool: 'type', ref: refOf(again, 'Name'), text: 'Lee' },
        { tool: 'click', ref: refOf(again, 'Send order') },
        { tool: 'click', ref: refOf(again, 'Preview') },
      ],
    });
    await expect(page.getByTestId('bridge-confirm-bar')).toContainText('Send order (step 2 of 3 of run_steps)');
    await page.getByTestId('bridge-confirm-deny').click();
    const no = await declined;
    expect(no.isError).toBe(true);
    const noText = textOf(no);
    expect(noText).toContain('stopped at step 2 (declined by the user)');
    expect(noText).toMatch(/3\. [^\n]*not run/i);
    expect(noText).toContain('Do not retry it');
    await expect(target.locator('#sent')).toHaveText('1');
    await expect(target.locator('#status')).toHaveText('Preview: Kim');

    // An invalid list runs nothing.
    const bad = await call(client, 'run_steps', { steps: [{ tool: 'type', ref: name, text: 'X' }, { tool: 'navigate', url: 'https://example.com' }] });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toContain('Nothing was run.');
    await expect(target.locator('[name=name]')).toHaveValue('Lee');
  } finally {
    await client.close();
  }
});

test('fill_form fills text, a select and a checkbox without submitting', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel, '/steps.html');
  try {
    const snap = await text(client, 'get_page');
    const out = await call(client, 'fill_form', {
      fields: [
        { ref: refOf(snap, 'Name'), value: 'Park' },
        { ref: refOf(snap, 'Email'), value: 'park@example.test' },
        { ref: refOf(snap, 'Size'), value: 'Large' },
        { ref: refOf(snap, 'Gift wrap'), value: true },
      ],
    });
    expect(out.isError).toBeUndefined();
    expect(textOf(out)).toContain('fill_form: 4 of 4 fields as asked');
    expect(textOf(out)).toContain('pressed no submit button');
    await expect(panel.target.locator('[name=name]')).toHaveValue('Park');
    await expect(panel.target.locator('[name=email]')).toHaveValue('park@example.test');
    await expect(panel.target.locator('[name=size]')).toHaveValue('l');
    await expect(panel.target.locator('[name=gift]')).toBeChecked();
    await expect(panel.target.locator('#sent')).toHaveText('0');
  } finally {
    await client.close();
  }
});

test('ask_page reads a long page in chunks with the reader model, keeps the real quote and drops the invented one', async ({ openPanel }) => {
  const settings = { providers: [{ id: 'reader', name: 'Stub', kind: 'openai', baseUrl: reader.url, model: 'stub-reader' }], activeProviderId: 'reader' };
  const { client } = await connect(openPanel, '/reader.html', settings);
  try {
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toContain('ask_page');
    const before = reader.calls.length;
    const out = await call(client, 'ask_page', { question: 'What is the membership fee next year?' });
    expect(out.isError).toBeUndefined();
    const answer = textOf(out);
    expect(answer).toContain("[A reader model's answer about the page content");
    expect(answer).toContain('42 euros per person.');
    expect(answer).toMatch(new RegExp(`- @\\d+: "${FACT.replace(/\./g, '\\.')}"`));
    expect(answer).not.toContain(INVENTED);
    expect(answer).toContain('1 quote was dropped');
    const calls = reader.calls.slice(before);
    expect(calls.length).toBeGreaterThan(1);
    for (const c of calls) expect(c.tools ?? []).toEqual([]);

    // A question the text does not answer comes back as one line.
    const none = textOf(await call(client, 'ask_page', { question: 'Who won the election?', offset: 0, length: 2000 }));
    expect(none.split('\n')).toHaveLength(1);
    expect(none).toContain('not found');
  } finally {
    await client.close();
  }
});

test('a plain CAPTCHA waits for the user, whose typed answer goes only into the page', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel, '/steps.html');
  const { page, target } = panel;
  try {
    // A wrong answer stays in the field after Skip: neither the result nor a later snapshot shows it.
    const first = call(client, 'navigate', { url: `${site.url}/captcha-plain.html` });
    const card = page.getByTestId('bridge-captcha-card');
    await expect(card).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('bridge-captcha-answer').fill('ZZ9Q');
    await page.getByTestId('bridge-captcha-type').click();
    await expect(target.locator('#captcha_code')).toHaveValue('ZZ9Q');
    await page.getByTestId('bridge-captcha-skip').click();
    const skipped = textOf(await first);
    expect(skipped).toContain('the user chose Skip');
    expect(skipped).not.toContain('ZZ9Q');
    expect(await text(client, 'get_page')).not.toContain('ZZ9Q');
    await expect(card).toHaveCount(0);

    const pending = call(client, 'reload');
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('bridge-captcha-tab')).toHaveText('Security check');
    await expect(page.getByTestId('bridge-captcha-image')).toHaveAttribute('src', /^data:image\/png;base64,/);
    await page.getByTestId('bridge-captcha-answer').fill('W7K2');
    await page.getByTestId('bridge-captcha-type').click();
    await expect(target.locator('#captcha_code')).toHaveValue('W7K2');
    // The user presses the page's own button; the call then returns the fresh page.
    await target.locator('#verify').click();
    const out = textOf(await pending);
    expect(out).toContain('the user solved it and it is gone');
    expect(out).toContain('Welcome, you are verified');
    expect(out).not.toContain('W7K2');
    await expect(card).toHaveCount(0);
  } finally {
    await client.close();
  }
});

test('a data-sitekey widget shows the notice until Skip; a page that only mentions the word does not', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel, '/steps.html');
  const { page } = panel;
  try {
    const word = textOf(await call(client, 'navigate', { url: `${site.url}/captcha-word.html` }));
    expect(word).not.toContain('A CAPTCHA (');
    await expect(page.getByTestId('bridge-captcha-card')).toHaveCount(0);

    const pending = call(client, 'navigate', { url: `${site.url}/captcha-sitekey.html` });
    await expect(page.getByTestId('bridge-captcha-card')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('bridge-captcha-image')).toHaveCount(0);
    // The tab is not brought forward by itself: the panel page stays in front.
    expect(await page.evaluate(() => document.visibilityState)).toBe('visible');
    await page.getByTestId('bridge-captcha-skip').click();
    const out = textOf(await pending);
    expect(out).toContain('A CAPTCHA (hCaptcha) is still shown: the user chose Skip');
    expect(out).toMatch(/Only the user can solve it/i);
  } finally {
    await client.close();
  }
});
