import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { expect, test, type Panel } from './fixtures';
import { freePort, mcpClient, textOf } from './mcp-client';

// The recon tools called the way an MCP client calls them, through a real bridge and side panel,
// against a fixture shop with an id-guessing bug and deliberately weak headers. *.test hosts map to
// 127.0.0.1, so shop.test and other.test are two sites on the same machine.

const SESSION = 'alice-session-0123456789';
const USERS: Record<string, { id: number; name: string; email: string }> = {
  '1': { id: 1, name: 'Alice', email: 'alice@shop.test' },
  '2': { id: 2, name: 'Bob', email: 'bob@shop.test' },
};

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data));
  });
}

interface Hit {
  method: string;
  path: string;
  cookie?: string;
  body: string;
  at: number;
}

const PAGE = `<!doctype html><html><head><title>Recon shop</title></head><body>
<h1>Shop</h1>
<button id="load" onclick="fetch('/api/users/1').then(r=>r.json()).then(u=>{document.getElementById('who').textContent=u.name})">Load profile</button>
<span id="who"></span>
<button id="note" onclick="fetch('/api/notes',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text:'hello',qty:1})}).then(r=>r.json()).then(j=>{document.getElementById('notes').textContent=String(j.n)})">Save note</button>
<span id="notes">0</span>
</body></html>`;

function listen(server: Server): Promise<number> {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));
}

/** The shop: no CSP or frame protection, a session cookie without HttpOnly, personal answers marked public. */
async function startShop() {
  const hits: Hit[] = [];
  let notes = 0;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const body = await readBody(req);
    hits.push({ method: req.method ?? '', path: url.pathname, cookie: req.headers.cookie, body, at: Date.now() });
    if (url.pathname === '/') return void res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': `sid=${SESSION}; Path=/` }).end(PAGE);
    const user = /^\/api\/users\/(\d+)$/.exec(url.pathname);
    if (user) {
      if (!req.headers.cookie?.includes(SESSION)) return void res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":"login"}');
      const record = USERS[user[1]];
      // The bug: any logged-in user gets any record.
      return void res.writeHead(record ? 200 : 404, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=600' }).end(JSON.stringify(record ?? { error: 'none' }));
    }
    if (url.pathname === '/api/notes' && req.method === 'POST') {
      notes++;
      return void res.writeHead(200, { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' }).end(JSON.stringify({ ok: true, n: notes }));
    }
    res.writeHead(404).end();
  });
  const port = await listen(server);
  return { url: `http://shop.test:${port}`, hits, notes: () => notes, close: () => server.close() };
}

/** Another site: it must never be reached. */
async function startOther() {
  const hits: Hit[] = [];
  const server = createServer((req, res) => {
    hits.push({ method: req.method ?? '', path: req.url ?? '', cookie: req.headers.cookie, body: '', at: Date.now() });
    res.writeHead(200).end('ok');
  });
  const port = await listen(server);
  return { url: `http://other.test:${port}`, hits, close: () => server.close() };
}

let shop: Awaited<ReturnType<typeof startShop>>;
let other: Awaited<ReturnType<typeof startOther>>;
test.beforeAll(async () => {
  shop = await startShop();
  other = await startOther();
});
test.afterAll(() => {
  shop.close();
  other.close();
});

const RECON = { toolGroups: { recon: true, qa: true } };

async function connect(openPanel: (url: string, settings?: object) => Promise<Panel>, settings: object = {}): Promise<{ panel: Panel; client: Client }> {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const panel = await openPanel(`${shop.url}/`, { ...RECON, ...settings, bridge: { enabled: true, port, token } });
  const client = await mcpClient('claude-code', port, token);
  await expect(panel.page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
  return { panel, client };
}

const call = async (client: Client, name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });
const text = async (client: Client, name: string, args: Record<string, unknown> = {}) => textOf(await call(client, name, args));
const refOf = (snap: string, name: string) => Number(new RegExp(`\\[(\\d+)\\][^\\n]*"${name}`).exec(snap)?.[1]);
const idOf = (list: string, pattern: RegExp) => list.split('\n').find((l) => pattern.test(l))?.match(/^\[([^\]]+)\]/)?.[1] ?? '';

/** Records the page (reloaded with the debugger on) and the request a button sends; returns its id. */
async function recordClick(client: Client, button: string, path: RegExp): Promise<string> {
  await text(client, 'reload');
  const snap = await text(client, 'get_page');
  await call(client, 'click', { ref: refOf(snap, button) });
  await expect.poll(async () => idOf(await text(client, 'list_requests', { type: 'api' }), path)).not.toBe('');
  return idOf(await text(client, 'list_requests', { type: 'api' }), path);
}

test('resend_request with another id gets another user\'s record back, sent with the recorded cookie, which the result never shows', async ({ openPanel }) => {
  const { client } = await connect(openPanel);
  try {
    const id = await recordClick(client, 'Load profile', /GET 200 [^ ]*\/api\/users\/1 /);
    const out = await call(client, 'resend_request', { id, url: `${shop.url}/api/users/2`, note: 'id 2 as Alice' });
    expect(out.isError).toBeUndefined();
    const result = textOf(out);
    expect(result).toContain('→ 200');
    expect(result).toContain('bob@shop.test');
    expect(result).toMatch(/JSON top-level keys: changed email, id, name/);
    expect(result).not.toContain(SESSION);
    expect(shop.hits.at(-1)).toMatchObject({ method: 'GET', path: '/api/users/2' });
    expect(shop.hits.at(-1)!.cookie).toContain(SESSION);
    // Recorded as its own request, marked resent with its note.
    const list = await text(client, 'list_requests', { type: 'all' });
    expect(list).toMatch(/resent from \[[^\]]+\] · note: id 2 as Alice/);
  } finally {
    await client.close();
  }
});

test('a POST resend is approved once and declined once', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel);
  const { page } = panel;
  try {
    const id = await recordClick(client, 'Save note', /POST 200 [^ ]*\/api\/notes /);
    await expect.poll(() => shop.notes()).toBe(1);

    const allowed = call(client, 'resend_request', { id, set_json: { qty: 5 } });
    await expect(page.getByTestId('bridge-confirm-bar')).toContainText('Resend POST');
    await expect(page.getByTestId('bridge-confirm-bar')).toContainText('json qty = 5');
    await page.getByTestId('bridge-confirm-allow').click();
    const ok = await allowed;
    expect(ok.isError).toBeUndefined();
    expect(textOf(ok)).toContain('"n":2');
    expect(shop.notes()).toBe(2);
    expect(JSON.parse(shop.hits.at(-1)!.body)).toEqual({ text: 'hello', qty: 5 });

    const declined = call(client, 'resend_request', { id, set_json: { qty: 6 } });
    await expect(page.getByTestId('bridge-confirm-bar')).toContainText('json qty = 6');
    await page.getByTestId('bridge-confirm-deny').click();
    const no = await declined;
    expect(no.isError).toBe(true);
    expect(textOf(no)).toContain('Nothing was sent');
    expect(textOf(no)).toContain('Do not retry');
    expect(shop.notes()).toBe(2);
  } finally {
    await client.close();
  }
});

test('a resend to another site is refused and never reaches it', async ({ openPanel }) => {
  const { client } = await connect(openPanel);
  try {
    const id = await recordClick(client, 'Load profile', /GET 200 [^ ]*\/api\/users\/1 /);
    const before = shop.hits.length;
    const out = await call(client, 'resend_request', { id, url: `${other.url}/collect` });
    expect(out.isError).toBe(true);
    expect(textOf(out)).toMatch(/not on the same site/);
    expect(other.hits).toHaveLength(0);
    expect(shop.hits.length).toBe(before);
  } finally {
    await client.close();
  }
});

test('the rate limit spaces a burst of resends and the cap refuses the one past it', async ({ openPanel }) => {
  const { client } = await connect(openPanel, { resendPerSecond: 1, resendCap: 3 });
  try {
    const id = await recordClick(client, 'Load profile', /GET 200 [^ ]*\/api\/users\/1 /);
    const from = shop.hits.length;
    const outs = [];
    for (let i = 0; i < 4; i++) outs.push(await call(client, 'resend_request', { id, note: `burst ${i}` }));
    expect(outs.slice(0, 3).every((o) => o.isError === undefined)).toBe(true);
    expect(outs[3].isError).toBe(true);
    expect(textOf(outs[3])).toMatch(/limit of 3 resends/);
    const times = shop.hits.slice(from).map((h) => h.at);
    expect(times).toHaveLength(3);
    for (let i = 1; i < times.length; i++) expect(times[i] - times[i - 1]).toBeGreaterThanOrEqual(900);
  } finally {
    await client.close();
  }
});

test('endpoint_map and check_security_headers describe the fixture shop from recorded traffic only', async ({ openPanel }) => {
  const { client } = await connect(openPanel);
  try {
    await recordClick(client, 'Load profile', /GET 200 [^ ]*\/api\/users\/1 /);
    const snap = await text(client, 'get_page');
    await call(client, 'click', { ref: refOf(snap, 'Save note') });
    await expect.poll(async () => text(client, 'list_requests', { type: 'api' })).toMatch(/\/api\/notes/);
    const hitsBefore = shop.hits.length;

    const map = await text(client, 'endpoint_map', { host: 'shop.test' });
    expect(map).toMatch(/GET shop\.test:\d+\/api\/users\/\{id\} · 1× · status 200 [^\n]*credentials: yes/);
    expect(map).toMatch(/POST shop\.test:\d+\/api\/notes [^\n]*body: qty, text/);
    expect(map).not.toContain(SESSION);
    expect(map).not.toContain('hello');

    const headers = await text(client, 'check_security_headers');
    expect(headers).toContain('No request was sent');
    expect(headers).toMatch(/Likely issue[\s\S]*\[cache-credentialed\]/);
    expect(headers).toContain('No Content-Security-Policy header.');
    expect(headers).toContain('Neither X-Frame-Options nor CSP frame-ancestors.');
    expect(headers).toMatch(/Cookie "sid" set with HttpOnly no/);
    expect(headers).not.toContain(SESSION);
    expect(shop.hits.length).toBe(hitsBefore);
  } finally {
    await client.close();
  }
});

test('the recon tools are absent while the group is off', async ({ openPanel }) => {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const panel = await openPanel(`${shop.url}/`, { toolGroups: { qa: true }, bridge: { enabled: true, port, token } });
  const client = await mcpClient('claude-code', port, token);
  try {
    await expect(panel.page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
    await expect.poll(async () => (await client.listTools()).tools.map((t) => t.name)).toContain('list_requests');
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain('resend_request');
    const out = await call(client, 'resend_request', { id: 'x' });
    expect(out.isError).toBe(true);
  } finally {
    await client.close();
  }
});

test('Export HAR saves HAR 1.2 with the cookie masked and says so', async ({ openPanel }) => {
  const { page, target } = await openPanel(`${shop.url}/`, { showDevtools: true });
  await page.getByTestId('tab-network').click();
  await expect(page.getByTestId('net-start')).toHaveText('●');
  await expect(page.getByTestId('net-start')).toHaveAccessibleName(/기록 시작|Start recording/);
  const aiOnly = page.getByTestId('net-ai-only');
  await expect(aiOnly).toHaveText('AI');
  // AI-only starts off: the page's own requests are listed.
  await expect(aiOnly).toHaveAttribute('aria-pressed', 'false');
  const inactive = await aiOnly.evaluate(el => getComputedStyle(el).backgroundColor);
  await page.getByTestId('net-start').click();
  await target.reload();
  await target.locator('#load').click();
  await expect(target.locator('#who')).toHaveText('Alice');
  const manual = page.getByTestId('net-row').filter({ hasText: '/api/users/1' });
  await expect(manual.first()).toBeVisible();
  await aiOnly.click();
  await expect(aiOnly).toHaveAttribute('aria-pressed', 'true');
  await expect(aiOnly).not.toHaveCSS('background-color', inactive);
  await expect(manual).toHaveCount(0);
  await aiOnly.click();
  await expect(aiOnly).toHaveAttribute('aria-pressed', 'false');
  await expect(manual.first()).toBeVisible();
  await page.getByTestId('net-copy').click();
  const download = page.waitForEvent('download');
  await page.getByTestId('net-export').click();
  const har = JSON.parse(await readFile((await (await download).path())!, 'utf8'));
  expect(har.log.version).toBe('1.2');
  expect(har.log.comment).toMatch(/masked/);
  const api = har.log.entries.find((e: { request: { url: string } }) => e.request.url.endsWith('/api/users/1'));
  expect(api).toBeTruthy();
  expect(api.response.status).toBe(200);
  expect(api.response.content.text).toContain('alice@shop.test');
  expect(api.request.headers.find((h: { name: string }) => h.name.toLowerCase() === 'cookie').value).toMatch(/redacted/);
  expect(JSON.stringify(har)).not.toContain(SESSION);
});
