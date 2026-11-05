import { createServer, type IncomingMessage, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';

const SITE_DIR = join(import.meta.dirname, 'fixtures/site');

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data));
  });
}

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
}

/** Static test site with a JSON login API. */
export async function startSite() {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname === '/api/login' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      await new Promise((r) => setTimeout(r, 200));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'session=abc123' });
      res.end(JSON.stringify({ ok: !!body.email && !!body.password, email: body.email, message: `welcome ${body.email}` }));
      return;
    }
    if (url.pathname === '/api/search') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results: [`${url.searchParams.get('q')} A`, `${url.searchParams.get('q')} B`] }));
      return;
    }
    const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    try {
      const data = await readFile(join(SITE_DIR, file));
      res.writeHead(200, { 'Content-Type': file.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/octet-stream' });
      res.end(data);
    } catch {
      res.writeHead(404).end('not found');
    }
  });
  const url = await listen(server);
  return { url, close: () => server.close() };
}

interface OAMessage {
  role: string;
  content: any;
  tool_calls?: any[];
}

function textOf(m: OAMessage): string {
  if (typeof m.content === 'string') return m.content;
  if (Array.isArray(m.content)) return m.content.map((p: any) => p.text ?? '').join('');
  return '';
}

function latestSnapshot(messages: OAMessage[]) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const t = textOf(messages[i]);
    if (t.includes('Interactive elements')) return t;
  }
  return '';
}

function refFor(snapshot: string, role: string, name: string) {
  const m = new RegExp(`\\[(\\d+)\\] ${role}(\\([a-z-]+\\))? "${name}`).exec(snapshot);
  if (!m) throw new Error(`mock: no ${role} "${name}" in snapshot:\n${snapshot.slice(0, 1500)}`);
  return Number(m[1]);
}

let callN = 0;
function call(name: string, args: object) {
  callN += 1;
  return { id: `mock_${callN}`, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

/**
 * Deterministic OpenAI-compatible "LLM". Picks a script by a tag in the first
 * user message and reads element refs from the snapshots the extension sends.
 */
export async function startMockLLM() {
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/v1/models') return json(200, { data: [{ id: 'mock-model' }, { id: 'mock-vision-vl' }] });
    if (url.pathname !== '/v1/chat/completions') return json(404, { error: 'not found' });

    const body = JSON.parse(await readBody(req));
    requests.push({ body, headers: req.headers });
    const messages: OAMessage[] = body.messages;
    const firstUser = textOf(messages.find((m) => m.role === 'user')!);
    // The user's own turn (screenshots of vision models also arrive as user messages).
    const userTurns = messages.map((m) => m.role === 'user' && textOf(m).includes('User request:'));
    const lastUserIdx = userTurns.includes(true) ? userTurns.lastIndexOf(true) : messages.map((m) => m.role).lastIndexOf('user');
    const step = messages.slice(lastUserIdx).filter((m) => m.role === 'assistant').length;
    const snap = latestSnapshot(messages);
    const reply = (content: string, tool_calls?: any[]) =>
      json(200, { choices: [{ message: { role: 'assistant', content, ...(tool_calls ? { tool_calls } : {}) } }] });

    try {
      if (firstUser.includes('scenario:login')) {
        if (step === 0) return reply('', [call('type', { ref: refFor(snap, 'textbox', 'Email'), text: 'test@example.com' })]);
        if (step === 1) return reply('', [call('type', { ref: refFor(snap, 'textbox', 'Password'), text: 'hunter2' })]);
        if (step === 2) return reply('', [call('select_option', { ref: refFor(snap, 'combobox', 'Country'), option: 'Korea' })]);
        if (step === 3) return reply('', [call('click', { ref: refFor(snap, 'checkbox', 'Remember me') })]);
        if (step === 4) return reply('', [call('click', { ref: refFor(snap, 'button', 'Log in') })]);
        return reply(`로그인 완료: ${snap.includes('Welcome test@example.com') ? '성공' : '실패'}`);
      }
      if (firstUser.includes('scenario:dialog')) {
        const last = textOf(messages[messages.length - 1]);
        if (step === 0) return reply('', [call('click', { ref: refFor(snap, 'button', 'Save draft') })]);
        if (step === 1) {
          if (!last.includes('alert: "Draft saved!"')) return reply('alert not reported');
          return reply('', [call('click', { ref: refFor(snap, 'button', 'Delete everything') })]);
        }
        if (step === 2) {
          if (!last.includes('answered Cancel') || !snap.includes('Kept')) return reply('confirm not cancelled');
          return reply('', [call('click', { ref: refFor(snap, 'button', 'Delete everything'), accept_dialog: true })]);
        }
        return reply(last.includes('answered OK') && snap.includes('Deleted') ? 'dialog ok' : 'confirm not accepted');
      }
      if (firstUser.includes('scenario:newtab')) {
        if (step === 0) return reply('', [call('click', { ref: refFor(snap, 'link', 'Search in a new tab') })]);
        return reply(snap.includes('Search products') ? 'newtab ok' : 'newtab fail');
      }
      if (firstUser.includes('scenario:far')) {
        if (step === 0) return reply('', [call('click', { ref: refFor(snap, 'button', 'Far away button') })]);
        if (step === 1) return reply('', [call('get_page_text', {})]);
        return reply(textOf(messages[messages.length - 1]).includes('Far button clicked') ? 'far ok' : 'far fail');
      }
      if (firstUser.includes('scenario:search')) {
        if (step === 0) return reply('', [call('navigate', { url: url.searchParams.get('site') ?? firstUser.match(/site=(\S+)/)![1] + '/page2.html' })]);
        if (step === 1) return reply('', [call('type', { ref: refFor(snap, 'textbox', 'Search products'), text: 'macbook', submit: true })]);
        return reply(snap.includes('macbook A') ? 'search ok' : 'search fail');
      }
      if (firstUser.includes('scenario:file')) {
        if (step === 0) return reply('', [call('list_files', {})]);
        if (step === 1) {
          const listing = textOf(messages[messages.length - 1]);
          const path = listing.split('\n').find((l) => l.includes('hello.txt'))?.split(' (')[0];
          return reply('', [call('read_file', { path })]);
        }
        const content = textOf(messages[messages.length - 1]);
        const code = /PINEAPPLE-\d+/.exec(content)?.[0] ?? 'not found';
        const leaked = messages.some((m) => textOf(m).includes('node_modules'));
        return reply(`코드는 ${code}${leaked ? ' (node_modules leaked)' : ''}`);
      }
      if (firstUser.includes('scenario:spa')) {
        if (step === 0) return reply('', [call('type', { ref: refFor(snap, 'textbox\\(time\\)', 'Delivery time'), text: '문 앞에 두세요' })]);
        if (step === 1) {
          const err = textOf(messages[messages.length - 1]);
          if (!err.includes('no effect')) return reply('expected a typing error for the time field');
          return reply('', [call('type', { ref: refFor(snap, 'textbox\\(time\\)', 'Delivery time'), text: '18:30' })]);
        }
        if (step === 2) return reply('', [call('type', { ref: refFor(snap, 'textbox', 'Notes'), text: '문 앞에 두세요' })]);
        if (step === 3) return reply('', [call('click', { ref: refFor(snap, 'button', 'Load results') })]);
        return reply(snap.includes('spa A') ? 'spa ok' : 'spa stale snapshot');
      }
      if (firstUser.includes('scenario:bad-ref')) {
        if (step === 0) return reply('', [call('click', { ref: 9999 })]);
        return reply(textOf(messages[messages.length - 1]).includes('not found') ? 'recovered' : 'no error seen');
      }
      return reply('OK');
    } catch (e) {
      return reply(`mock error: ${(e as Error).message}`);
    }
  });
  const url = await listen(server);
  return { url: `${url}/v1`, requests, close: () => server.close() };
}
