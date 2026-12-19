import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { imageSize } from '../../src/lib/read/image-size';
import { expect, test, type Panel } from './fixtures';
import { freePort, mcpClient, textOf, type Content } from './mcp-client';
import { startSite, startWsEcho } from './servers';

// The deeper recon tools called the way an MCP client calls them, through a real bridge and side
// panel: cookies and storage, the page's scripts, WebSocket frames, the two-account comparison and
// the screenshot overview of a long page. *.test hosts map to 127.0.0.1.

const b64url = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const JWT = `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ sub: 'alice-77', exp: 1893456000, iat: 1765000000 })}.c2lnbmF0dXJlLXNlY3JldA`;
const GOOGLE_KEY = 'AIzaSyD-fake0123456789abcdefghijklmnopq';
const SESSIONS: Record<string, { id: number; name: string }> = { 'alice-session-1111': { id: 1, name: 'Alice' }, 'bob-session-2222': { id: 2, name: 'Bob' } };
const ALICE = 'alice-session-1111';
const BOB = 'bob-session-2222';

interface Hit {
  method: string;
  path: string;
  cookie?: string;
}

function listen(server: Server): Promise<number> {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data));
  });
}

const html = (body: string) => `<!doctype html><html><head><title>Recon lab</title></head><body>${body}</body></html>`;

const APP_JS = `function show(q){var el=document.getElementById('out');el.innerHTML=q;}fetch("/api/v2/items").then(function(r){return r.text()});//# sourceMappingURL=app.js.map`;

function sessionOf(req: IncomingMessage): string | undefined {
  return /(?:^|;\s*)sid=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
}

/** The lab: a storage page, a scripts page, a socket page, and an API with two users. */
async function startLab(wsPort: number) {
  const hits: Hit[] = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    await readBody(req);
    hits.push({ method: req.method ?? '', path: url.pathname, cookie: req.headers.cookie });
    const send = (status: number, type: string, body: string, headers: Record<string, string | string[]> = {}) => void res.writeHead(status, { 'Content-Type': type, ...headers }).end(body);
    if (url.pathname === '/storage') {
      return send(200, 'text/html', html(`<h1>Storage</h1><script>localStorage.setItem('access_token', ${JSON.stringify(JWT)});localStorage.setItem('theme','dark');sessionStorage.setItem('step','2');</script>`), {
        'Set-Cookie': ['sid=storage-sid-value; Path=/; HttpOnly', 'session_token=readable-token-value; Path=/', 'pref=compact; Path=/; SameSite=Lax', 'remember_me=yes; Path=/; Max-Age=31536000'],
      });
    }
    if (url.pathname === '/scripts') {
      return send(200, 'text/html', html(`<h1>Scripts</h1><div id="out"></div><script src="/app.js"></script><script>var config = { apiKey: "${GOOGLE_KEY}" };\nfetch('/api/v1/orders');\ndocument.getElementById('out').innerHTML = location.hash;</script>`));
    }
    if (url.pathname === '/app.js') return send(200, 'application/javascript', APP_JS);
    if (url.pathname === '/socket') {
      return send(200, 'text/html', html(`<h1>Socket</h1><span id="got"></span><script>var ws=new WebSocket('ws://shop.test:${wsPort}/live');ws.onopen=function(){ws.send(JSON.stringify({type:'auth',token:'tok-secret-123456',user:'alice'}));ws.send('plain hello')};ws.onmessage=function(e){document.getElementById('got').textContent+=e.data+' '};</script>`));
    }
    if (url.pathname === '/login-as') {
      const who = url.searchParams.get('u') === 'bob' ? BOB : ALICE;
      return send(200, 'text/html', html(`<h1>Logged in</h1>`), { 'Set-Cookie': `sid=${who}; Path=/` });
    }
    if (url.pathname === '/app') {
      return send(
        200,
        'text/html',
        html(`<h1>App</h1><button onclick="fetch('/api/me').then(r=>r.text()).then(t=>{document.getElementById('o').textContent=t})">Load me</button>
<button onclick="fetch('/api/orders/1').then(r=>r.text()).then(t=>{document.getElementById('o').textContent=t})">Load order</button>
<button onclick="fetch('/api/notes',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}).then(r=>r.text())">Save note</button><pre id="o"></pre>`),
      );
    }
    const user = SESSIONS[sessionOf(req) ?? ''];
    if (url.pathname.startsWith('/api/')) {
      if (!user) return send(401, 'application/json', '{"error":"login"}');
      if (url.pathname === '/api/me') return send(200, 'application/json', JSON.stringify({ id: user.id, name: user.name, email: `${user.name.toLowerCase()}@shop.test` }));
      // The bug under test: any logged-in user gets order 1.
      if (url.pathname === '/api/orders/1') return send(200, 'application/json', '{"order":1,"owner":1,"total":42}');
      if (url.pathname === '/api/notes') return send(200, 'application/json', '{"ok":true}');
      return send(200, 'application/json', '{"items":[]}');
    }
    send(404, 'text/plain', 'not found');
  });
  const port = await listen(server);
  return { url: `http://shop.test:${port}`, hits, close: () => server.close() };
}

let ws: Awaited<ReturnType<typeof startWsEcho>>;
let lab: Awaited<ReturnType<typeof startLab>>;
let site: Awaited<ReturnType<typeof startSite>>;
test.beforeAll(async () => {
  ws = await startWsEcho();
  lab = await startLab(ws.port);
  site = await startSite();
});
test.afterAll(() => {
  lab.close();
  ws.close();
  site.close();
});

const RECON = { toolGroups: { recon: true, qa: true }, language: 'en' };

async function connect(openPanel: (url: string, settings?: object) => Promise<Panel>, url: string, settings: object = {}): Promise<{ panel: Panel; client: Client }> {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const panel = await openPanel(url, { ...RECON, ...settings, bridge: { enabled: true, port, token } });
  const client = await mcpClient('claude-code', port, token);
  await expect(panel.page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
  return { panel, client };
}

const call = (client: Client, name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });
const text = async (client: Client, name: string, args: Record<string, unknown> = {}) => textOf(await call(client, name, args));
const refOf = (snap: string, name: string) => Number(new RegExp(`\\[(\\d+)\\][^\\n]*"${name}`).exec(snap)?.[1]);
const idOf = (list: string, pattern: RegExp) => list.split('\n').find((l) => pattern.test(l))?.match(/^\[([^\]]+)\]/)?.[1] ?? '';

async function recordClick(client: Client, button: string, path: RegExp): Promise<string> {
  await text(client, 'reload');
  const snap = await text(client, 'get_page');
  await call(client, 'click', { ref: refOf(snap, button) });
  await expect.poll(async () => idOf(await text(client, 'list_requests', { type: 'all' }), path)).not.toBe('');
  return idOf(await text(client, 'list_requests', { type: 'all' }), path);
}

test('get_storage lists HttpOnly cookies with their flags and the storage, hides values, and points at what to verify', async ({ openPanel }) => {
  const { client } = await connect(openPanel, `${lab.url}/storage`);
  try {
    const out = await text(client, 'get_storage');
    expect(out).toMatch(/sid · shop\.test \/ · session \(no expiry\) · \d+ B · HttpOnly/);
    expect(out).toMatch(/pref · .*SameSite=Lax/);
    expect(out).not.toContain('storage-sid-value');
    expect(out).not.toContain('readable-token-value');
    expect(out).toMatch(/access_token · \d+ chars · \(hidden: JWT — header \{"alg":"HS256","typ":"JWT"\}; claims: sub, exp, iat; exp 2030-01-01/);
    expect(out).not.toContain('alice-77');
    expect(out).toMatch(/theme · \d+ chars · dark/);
    expect(out).toMatch(/sessionStorage of http:\/\/shop\.test:\d+/);
    expect(out).toMatch(/To verify/);
    expect(out).toMatch(/"session_token" looks like a session cookie but has no HttpOnly/);
    expect(out).toMatch(/Key "access_token" in localStorage/);
    expect(out).toMatch(/"remember_me" .*expires/);
    expect(await text(client, 'get_storage', { kind: 'cookies', filter: 'pref' })).not.toMatch(/sid ·|theme/);
  } finally {
    await client.close();
  }
});

test('get_storage shows values for a site the user opened up', async ({ openPanel }) => {
  const { client } = await connect(openPanel, `${lab.url}/storage`, { rawRequestSites: 'shop.test' });
  try {
    const out = await text(client, 'get_storage');
    expect(out).toContain('storage-sid-value');
    expect(out).toContain(JWT);
  } finally {
    await client.close();
  }
});

test('search_sources finds endpoints, a shortened key and sinks in external and inline scripts without fetching them again, and get_source reads around a match', async ({ openPanel }) => {
  const { client } = await connect(openPanel, `${lab.url}/scripts`);
  try {
    const before = lab.hits.filter((h) => h.path === '/app.js').length;
    const endpoints = await text(client, 'search_sources', { preset: 'endpoints' });
    expect(endpoints).toMatch(/\[s\d+\] http:\/\/shop\.test:\d+\/app\.js · 1 match/);
    expect(endpoints).toContain('/api/v2/items');
    expect(endpoints).toContain('/api/v1/orders');
    expect(endpoints).toMatch(/inline-1/);
    expect(endpoints).toMatch(/nothing was fetched/);

    const secrets = await text(client, 'search_sources', { preset: 'secrets' });
    expect(secrets).toContain('Google API key AIza…pq');
    expect(secrets).not.toContain(GOOGLE_KEY);

    const sinks = await text(client, 'search_sources', { preset: 'sinks' });
    expect(sinks).toMatch(/app\.js · 1 match/);
    expect(sinks).toMatch(/inline-1.*\n\s+3:\d+/);
    expect(await text(client, 'search_sources', { preset: 'sourcemaps' })).toContain('sourceMappingURL=app.js.map');
    expect(lab.hits.filter((h) => h.path === '/app.js').length).toBe(before);

    const id = /\[(s\d+)\] http:\/\/shop\.test:\d+\/app\.js/.exec(endpoints)![1];
    const source = await text(client, 'get_source', { script: id, line: 1, column: APP_JS.indexOf('innerHTML') + 1, before: 3, after: 3 });
    expect(source).toMatch(/> 1 \| function show/);
    const inlineId = /\[(s\d+)\] [^\n]*inline-1/.exec(endpoints)![1];
    const inline = await text(client, 'get_source', { script: inlineId, line: 1, before: 0, after: 5 });
    // Shortened in place, so lines and columns stay where search_sources said they are.
    expect(inline).toContain(`AIza${'•'.repeat(GOOGLE_KEY.length - 6)}pq`);
    expect(inline).not.toContain(GOOGLE_KEY);
  } finally {
    await client.close();
  }
});

test('list_sockets and get_frames show a WebSocket and its frames in both directions, credential fields hidden', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel, `${site.url}/index.html`);
  try {
    // Opened while the panel records, so the connection is seen from its start.
    await text(client, 'navigate', { url: `${lab.url}/socket` });
    await expect.poll(() => ws.received.length).toBeGreaterThanOrEqual(2);
    await expect.poll(async () => text(client, 'list_sockets')).toMatch(/2 sent, 2 received/);
    const list = await text(client, 'list_sockets');
    expect(list).toMatch(/\[ws\d+\] WebSocket ws:\/\/shop\.test:\d+\/live · 101 · open/);
    expect(list).toMatch(/Sending frames is not possible/);
    const id = /\[(ws\d+)\]/.exec(list)![1];
    const frames = await text(client, 'get_frames', { id });
    expect(frames).toMatch(/→ sent .*"user":"alice"/);
    expect(frames).not.toContain('tok-secret-123456');
    expect(frames).toMatch(/← received .*echo:plain hello/);
    expect(await text(client, 'get_frames', { id, direction: 'sent', filter: 'plain' })).toMatch(/1 of 1 matching/);

    // The user sees them in the Network view too.
    await panel.page.getByTestId('tab-network').click();
    await panel.page.getByTestId('net-ai-only').click();
    await panel.page.getByTestId('net-row').filter({ hasText: '/live' }).first().click();
    await panel.page.getByTestId('net-frames-tab').click();
    await expect(panel.page.getByTestId('net-frames')).toContainText('echo:plain hello');
  } finally {
    await client.close();
  }
});

test('resend_request as identity B and compare_access compare two accounts; anonymous is denied; the identity is never shown', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel, `${lab.url}/login-as?u=bob`);
  const { page } = panel;
  try {
    // The user saves the tab's login (Bob) as identity B in the Developer tools tab.
    await page.getByTestId('tab-network').click();
    await page.getByTestId('devtools-resend').click();
    await page.getByTestId('identity-name').fill('B');
    await page.getByTestId('identity-save').click();
    await expect(page.getByTestId('identity-note')).toContainText('Saved identity B');
    await expect(page.getByTestId('identity-row')).toContainText('shop.test');

    // Back to Alice, and record her requests.
    await text(client, 'navigate', { url: `${lab.url}/login-as?u=alice` });
    await text(client, 'navigate', { url: `${lab.url}/app` });
    const me = await recordClick(client, 'Load me', /GET 200 [^ ]*\/api\/me /);
    const order = await recordClick(client, 'Load order', /GET 200 [^ ]*\/api\/orders\/1 /);
    const note = await recordClick(client, 'Save note', /POST 200 [^ ]*\/api\/notes /);

    const asB = await call(client, 'resend_request', { id: me, as: 'B' });
    expect(asB.isError).toBeUndefined();
    expect(textOf(asB)).toMatch(/as identity "B"/);
    expect(textOf(asB)).toContain('"name":"Bob"');
    expect(textOf(asB)).not.toContain(BOB);
    expect(textOf(asB)).not.toContain(ALICE);
    expect(lab.hits.at(-1)!.cookie).toContain(BOB);
    expect(lab.hits.at(-1)!.cookie).not.toContain(ALICE);

    const table = await text(client, 'compare_access', { ids: [me, order, note], as: 'B' });
    expect(table).toMatch(new RegExp(`\\[${me}\\] GET [^|]*/api/me \\| 200, \\d+ B \\| 200, \\d+ B \\| different`));
    expect(table).toMatch(/JSON keys: changed email, id, name/);
    expect(table).toMatch(new RegExp(`\\[${order}\\].*same data came back`));
    expect(table).toMatch(new RegExp(`\\[${note}\\].*skipped: POST is not GET or HEAD`));
    expect(table).not.toContain(BOB);

    const anon = await text(client, 'compare_access', { ids: [me], as: 'anonymous' });
    expect(anon).toMatch(/denied/);
    expect(lab.hits.at(-1)!.cookie ?? '').not.toContain('sid=');

    const missing = await call(client, 'compare_access', { ids: [me], as: 'C' });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toMatch(/Save this tab's login as identity B/);

    // The user deletes it.
    await page.getByTestId('identity-delete').click();
    await expect(page.getByTestId('identity-row')).toHaveCount(0);
  } finally {
    await client.close();
  }
});

test('the overview of a 20-screen page lays its bands out in readable columns within 1568 px', async ({ openPanel }) => {
  const { client } = await connect(openPanel, `${site.url}/longpage.html?sections=23`);
  try {
    const out = await call(client, 'screenshot', { overview: true });
    const c = out.content as Content;
    expect(c[0].text).toMatch(/21 parts of one screen/);
    expect(c[0].text).toMatch(/laid out in \d+ columns, read top to bottom/);
    const columns = Number(/laid out in (\d+) columns/.exec(c[0].text!)![1]);
    const img = c.filter((x) => x.type === 'image');
    expect(img).toHaveLength(1);
    const s = imageSize(Uint8Array.from(Buffer.from(img[0].data!, 'base64')))!;
    expect(Math.max(s.w, s.h)).toBeLessThanOrEqual(1568);
    // Each band keeps a useful width.
    expect((s.w - (columns - 1) * 8) / columns).toBeGreaterThanOrEqual(250);
    const part = await call(client, 'screenshot', { part: 21 });
    expect((part.content as Content)[0].text).toMatch(/Part 21 of 21/);
  } finally {
    await client.close();
  }
});
