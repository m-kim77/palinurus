import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { expect, test, type Panel } from './fixtures';
import { freePort, mcpClient, textOf } from './mcp-client';
import { startWsEcho } from './servers';

// One page puts a distinct canary in every channel a tool can read. Every reading tool is called
// through a real bridge and side panel, with and without search arguments that are prefixes of a
// canary and with small limits that cut through one. No canary, and no run of more than 6 of its
// characters, may come out, nor be in the HAR export. With the site opened up, the canaries show.

const canary = (tag: string) => `cn${tag}${randomBytes(6).toString('hex')}`;
const C = {
  urlQuery: canary('UQ'),
  reqHeader: canary('RH'),
  resHeader: canary('SH'),
  jsonReq: canary('JQ'),
  jsonRes: canary('JR'),
  form: canary('FB'),
  cookie: canary('CK'),
  local: canary('LS'),
  session: canary('SS'),
  consoleLine: canary('CL'),
  thrown: canary('TE'),
  link: canary('LK'),
  tab: canary('TU'),
  srcQuoted: canary('SQ'),
  srcAssign: canary('SA'),
  wsFrame: canary('WF'),
  password: canary('PW'),
};
const ALL = Object.values(C);

/** The canaries, or 7-character runs of them (case ignored), found in a text. */
function leaks(text: string, canaries: readonly string[] = ALL): string[] {
  const lower = text.toLowerCase();
  return canaries.filter((c) => Array.from({ length: c.length - 6 }, (_, i) => c.slice(i, i + 7).toLowerCase()).some((p) => lower.includes(p)));
}

function listen(server: Server): Promise<number> {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));
}

function drain(req: IncomingMessage): Promise<void> {
  return new Promise((resolve) => {
    req.on('data', () => {});
    req.on('end', () => resolve());
  });
}

function canaryPage(wsPort: number): string {
  return `<!doctype html><html><head><title>Canary lab</title></head><body>
<h1>Canary lab</h1>
<a href="/next?token=${C.link}">Next page</a>
<label>Password <input id="pw" type="password" name="password" value="${C.password}"></label>
<button id="run" onclick="run()">Run</button>
<p id="done"></p>
<script>
var config = { apiKey: "${C.srcQuoted}" };
window.authToken = '${C.srcAssign}';
function run() {
  document.getElementById('pw').type = 'text';
  document.cookie = 'session_id=${C.cookie}; path=/';
  localStorage.setItem('access_token', '${C.local}');
  sessionStorage.setItem('refresh_token', '${C.session}');
  console.error('login failed token=${C.consoleLine}');
  setTimeout(function () { throw new Error('refused api_key=${C.thrown}'); }, 0);
  fetch('/api/data?access_token=${C.urlQuery}', { method: 'POST', headers: { 'Authorization': 'Bearer ${C.reqHeader}', 'Content-Type': 'application/json' }, body: JSON.stringify({ password: '${C.jsonReq}' }) });
  fetch('/api/form', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'user=ann&password=${C.form}' });
  var ws = new WebSocket('ws://shop.test:${wsPort}/live');
  ws.onopen = function () { ws.send(JSON.stringify({ type: 'auth', token: '${C.wsFrame}' })); };
  ws.onmessage = function () { document.getElementById('done').textContent = 'done'; };
}
</script></body></html>`;
}

async function startLab(wsPort: number) {
  const server = createServer(async (req, res) => {
    await drain(req);
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    if (path === '/canary') return void res.writeHead(200, { 'Content-Type': 'text/html' }).end(canaryPage(wsPort));
    if (path === '/api/data') return void res.writeHead(200, { 'Content-Type': 'application/json', 'X-Auth-Token': C.resHeader }).end(JSON.stringify({ ok: true, session: { token: C.jsonRes } }));
    if (path === '/api/form') return void res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
  });
  const port = await listen(server);
  return { url: `http://shop.test:${port}`, close: () => server.close() };
}

let ws: Awaited<ReturnType<typeof startWsEcho>>;
let lab: Awaited<ReturnType<typeof startLab>>;
test.beforeAll(async () => {
  ws = await startWsEcho();
  lab = await startLab(ws.port);
});
test.afterAll(() => {
  lab.close();
  ws.close();
});

const RECON = { toolGroups: { recon: true, qa: true }, language: 'en' };
const pageUrl = () => `${lab.url}/canary?access_token=${C.tab}`;

async function connect(openPanel: (url: string, settings?: object) => Promise<Panel>, settings: object = {}): Promise<{ panel: Panel; client: Client }> {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const panel = await openPanel(pageUrl(), { ...RECON, ...settings, bridge: { enabled: true, port, token } });
  const client = await mcpClient('claude-code', port, token);
  await expect(panel.page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
  return { panel, client };
}

const text = async (client: Client, name: string, args: Record<string, unknown> = {}) => textOf(await client.callTool({ name, arguments: args }));
const refOf = (snap: string, name: string) => Number(new RegExp(`\\[(\\d+)\\][^\\n]*"${name}`).exec(snap)?.[1]);
const idOf = (list: string, pattern: RegExp) => list.split('\n').find((l) => pattern.test(l))?.match(/^\[([^\]]+)\]/)?.[1] ?? '';

/** Opens the lab, runs it, and waits until every channel holds its canary. Returns the results seen on the way. */
async function runLab(client: Client): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  out.navigate = await text(client, 'navigate', { url: pageUrl() });
  const snap = await text(client, 'get_page');
  out.get_page_before = snap;
  out.click = await text(client, 'click', { ref: refOf(snap, 'Run') });
  await expect.poll(() => ws.received.some((r) => r.includes('auth'))).toBe(true);
  await expect.poll(async () => text(client, 'list_requests', { type: 'all' })).toMatch(/\/api\/form/);
  await expect.poll(async () => text(client, 'get_console')).toMatch(/refused/);
  return out;
}

/** Every reading tool, with and without prefixes of the canaries and with limits that cut through one. */
async function readEverything(client: Client): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const prefixes = (c: string) => [c.slice(0, 4), c.slice(0, 8)];
  const put = async (label: string, name: string, args: Record<string, unknown> = {}) => void (out[label] = await text(client, name, args));
  await put('get_page', 'get_page');
  await put('get_page_text', 'get_page_text');
  await put('list_tabs', 'list_tabs');
  for (const q of [...prefixes(C.password), ...prefixes(C.link), 'Next']) await put(`find ${q}`, 'find', { query: q });
  for (const q of [...prefixes(C.password), 'token']) await put(`search_text ${q}`, 'search_text', { query: q });
  const snap = out.get_page;
  for (const max of [200, 4000]) await put(`get_html ${max}`, 'get_html', { refs: [refOf(snap, 'Password'), refOf(snap, 'Next page')].filter(Boolean), up: 1, max_chars: max });
  const list = await text(client, 'list_requests', { type: 'all' });
  out.list_requests = list;
  for (const q of [...prefixes(C.urlQuery), 'api']) {
    await put(`list_requests ${q}`, 'list_requests', { type: 'all', query: q, limit: 2 });
    await put(`inspect_request ${q}`, 'inspect_request', { query: q });
  }
  for (const path of [/\/api\/data/, /\/api\/form/, /\/canary/]) {
    const id = idOf(list, path);
    for (const max of [200, 230, 40000]) await put(`get_request ${path} ${max}`, 'get_request', { id, max_body: max });
  }
  for (const q of ['', ...prefixes(C.thrown), ...prefixes(C.consoleLine), 'token']) await put(`get_console ${q}`, 'get_console', { query: q, limit: 5 });
  for (const f of ['', 'session', 'access', 'refresh', ...prefixes(C.local)]) {
    for (const max of [10, 40, 4000]) await put(`get_storage ${f} ${max}`, 'get_storage', { filter: f, max_value_chars: max });
  }
  for (const q of [...prefixes(C.srcQuoted), ...prefixes(C.srcAssign), 'apiKey', 'authToken']) await put(`search_sources ${q}`, 'search_sources', { query: q });
  await put('search_sources secrets', 'search_sources', { preset: 'secrets' });
  await put('get_source', 'get_source', { url: pageUrl(), line: 1, after: 40 });
  const sockets = await text(client, 'list_sockets');
  out.list_sockets = sockets;
  const wsId = /\[(ws\d+)\]/.exec(sockets)?.[1] ?? 'ws1';
  for (const f of ['', ...prefixes(C.wsFrame), 'auth']) {
    for (const max of [20, 30, 4000]) await put(`get_frames ${f} ${max}`, 'get_frames', { id: wsId, filter: f, max_chars: max });
  }
  await put('check_security_headers', 'check_security_headers');
  await put('endpoint_map', 'endpoint_map');
  return out;
}

function leaksIn(results: Record<string, string>, canaries: readonly string[] = ALL): string[] {
  return Object.entries(results).flatMap(([label, t]) => leaks(t, canaries).map((c) => `${label}: ${c}`));
}

test('no canary, or 7 characters of one, comes out of any tool on a masked site', async ({ openPanel }) => {
  test.setTimeout(180_000);
  const { client } = await connect(openPanel);
  try {
    const seen = await runLab(client);
    const read = await readEverything(client);
    // The tools did read the channels: the requests, the socket and the storage are there.
    expect(read.list_requests).toMatch(/\/api\/data/);
    expect(read.list_sockets).toMatch(/WebSocket/);
    expect(read['get_storage  4000']).toMatch(/access_token/);
    expect(read['search_sources apiKey']).toMatch(/apiKey/);
    expect(read['get_console ']).toMatch(/refused/);
    expect(read['get_frames  4000']).toMatch(/auth/);
    expect(read.get_page_text).toMatch(/Canary lab/);
    expect(read['get_request /\\/api\\/data/ 40000']).toMatch(/session/);
    expect(read.list_tabs).toMatch(/shop\.test/);
    expect(leaksIn({ ...seen, ...read })).toEqual([]);
  } finally {
    await client.close();
  }
});

test('on a site the user opened up the canaries show', async ({ openPanel }) => {
  test.setTimeout(120_000);
  const { client } = await connect(openPanel, { rawRequestSites: 'shop.test' });
  try {
    await runLab(client);
    const list = await text(client, 'list_requests', { type: 'all' });
    const detail = await text(client, 'get_request', { id: idOf(list, /\/api\/data/), max_body: 40000 });
    expect(detail).toContain(C.reqHeader);
    expect(detail).toContain(C.jsonRes);
    expect(await text(client, 'get_storage', { max_value_chars: 4000 })).toContain(C.local);
    expect(await text(client, 'get_console')).toContain(C.consoleLine);
    expect(await text(client, 'list_tabs')).toContain(C.tab);
  } finally {
    await client.close();
  }
});

test('the HAR export holds no canary', async ({ openPanel }) => {
  const { page, target } = await openPanel(pageUrl(), { showDevtools: true });
  await page.getByTestId('tab-network').click();
  await page.getByTestId('net-ai-only').click();
  await page.getByTestId('net-start').click();
  await target.reload();
  await target.locator('#run').click();
  await expect(target.locator('#done')).toHaveText('done');
  await expect(page.getByTestId('net-row').filter({ hasText: '/api/form' }).first()).toBeVisible();
  await page.getByTestId('net-copy').click();
  const download = page.waitForEvent('download');
  await page.getByTestId('net-export').click();
  const har = await readFile((await (await download).path())!, 'utf8');
  expect(har).toMatch(/\/api\/data/);
  expect(leaks(har)).toEqual([]);
});
