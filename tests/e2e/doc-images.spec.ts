/**
 * Opt-in pictures for the README and the guides:
 *   DOC_IMAGES=1 EXT_DIR=$PWD/dist-run npx playwright test doc-images
 * Writes docs/images/features/<ko|en>/<scene>.png: the real side panel next to a demo page, in a
 * window frame with numbered marks and a legend. The model is a scripted stand-in and the sites are
 * local demo pages, so every run draws the same picture. `-g "ko chat"` redraws one of them.
 * The frame is set in fonts that ship with macOS; on another system the titles fall back to other faces.
 */
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { chromium, type Locator, type Page } from '@playwright/test';
import { openAutomation, ask, test as base, expect, openAutoOptions, openSettings } from './fixtures';
import { COPY, type Lang, type SceneName } from './doc-images.copy';
import { freePort, mcpClient } from './mcp-client';
import { startMockLLM } from './servers';

const EXT_DIR = process.env.EXT_DIR ?? join(import.meta.dirname, '../../dist');
const OUT = join(import.meta.dirname, '../../docs/images/features');
const PAGE_W = 600;
const PANEL_W = 400;
const H = 640;
const WINDOW_W = PAGE_W + 1 + PANEL_W;
const MODEL = 'qwen3-vl:8b';
const LANGS: Lang[] = ['ko', 'en'];

/** Twice the pixels, so the pictures stay sharp when GitHub scales them to the column width. */
const test = base.extend({
  context: async ({}, use) => {
    const context = await chromium.launchPersistentContext('', {
      channel: 'chromium',
      headless: !process.env.HEADED,
      viewport: { width: 1200, height: 800 },
      deviceScaleFactor: 2,
      args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`, '--host-resolver-rules=MAP *.test 127.0.0.1'],
    });
    await use(context);
    await context.close();
  },
});

test.skip(!process.env.DOC_IMAGES, 'set DOC_IMAGES=1');

// The servers answer in the language and for the scene of the test that is running. This state is
// per worker process: each worker starts its own servers, and the tests of a file run one at a time.
let lang: Lang = 'ko';
let scene: SceneName = 'chat';
/** What the stand-in servers could not answer as scripted. A picture is not written while this has entries. */
let scriptErrors: string[] = [];

const readBody = (req: IncomingMessage) =>
  new Promise<string>((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => (data += chunk));
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
/** A handler that answers 500 and records the reason when the script cannot go on, instead of leaving the request open. */
const scripted =
  (handle: (req: IncomingMessage, res: ServerResponse) => Promise<unknown>) =>
  (req: IncomingMessage, res: ServerResponse): void => {
    handle(req, res).catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      scriptErrors = [...scriptErrors, `${req.method} ${req.url}: ${reason}`];
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: reason }));
    });
  };
const listen = (server: Server) => new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));

const STYLE = `<style>
  * { box-sizing: border-box; }
  body { margin: 0; font: 15px/1.5 -apple-system, "Segoe UI", Roboto, "Apple SD Gothic Neo", sans-serif; color: #1d2129; background: #f5f6f8; }
  header { display: flex; align-items: center; gap: 10px; padding: 14px 24px; background: #fff; border-bottom: 1px solid #e3e5ea; font-weight: 700; font-size: 17px; }
  header i { width: 22px; height: 22px; border-radius: 6px; background: #187e80; }
  header nav { margin-left: auto; display: flex; gap: 18px; font-weight: 500; font-size: 14px; color: #5b6270; }
  main { max-width: 560px; margin: 28px auto; padding: 0 24px; }
  .card { background: #fff; border: 1px solid #e3e5ea; border-radius: 14px; padding: 26px; }
  h1 { margin: 0 0 16px; font-size: 24px; }
  label { display: block; margin: 12px 0 6px; font-weight: 600; font-size: 14px; }
  input { width: 100%; padding: 10px 12px; border: 1px solid #cfd3da; border-radius: 9px; font-size: 15px; }
  button { margin-top: 20px; width: 100%; padding: 12px; border: 0; border-radius: 9px; background: #193f52; color: #fff; font-size: 15px; font-weight: 600; }
  button.quiet { margin-top: 10px; background: #eef0f4; color: #1d2129; }
  #msg { min-height: 22px; margin: 12px 0 0; color: #d92d20; font-weight: 600; }
  .stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-top: 16px; }
  .stat { background: #f5f6f8; border-radius: 10px; padding: 14px; } .stat b { display: block; font-size: 22px; }
  .grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 14px; }
  .product { background: #fff; border: 1px solid #e3e5ea; border-radius: 14px; padding: 16px; }
  .product .img { height: 92px; border-radius: 10px; margin-bottom: 10px; }
  .product h2 { margin: 0; font-size: 15px; } .price { color: #187e80; font-weight: 700; font-size: 17px; }
  .line { display: flex; justify-content: space-between; padding: 12px 0; border-bottom: 1px solid #eef0f4; }
  .total { display: flex; justify-content: space-between; padding: 14px 0 0; font-weight: 700; font-size: 17px; }
  article p { font-size: 15.5px; line-height: 1.7; }
  .muted { color: #5b6270; margin: 0; }
</style>`;
const SWATCHES = ['#dfe7ff', '#ffe6da', '#dcf5e6', '#efe3ff'];

const doc = (title: string, brand: string, nav: readonly string[], body: string) =>
  `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><title>${title}</title>${STYLE}</head><body>
<header><i></i>${brand}<nav>${nav.map((n) => `<span>${n}</span>`).join('')}</nav></header>${body}</body></html>`;

function signInPage(): string {
  const p = COPY[lang].site;
  return doc(
    `Acme Cloud – ${p.signIn}`,
    'Acme Cloud',
    p.cloudNav,
    `<main style="max-width:420px">
  <form id="f" class="card" novalidate>
    <h1>${p.signIn}</h1>
    <label for="email">${p.email}</label><input id="email" type="email" autocomplete="off">
    <label for="pw">${p.password}</label><input id="pw" type="password">
    <button type="submit">${p.signIn}</button>
    <p id="msg" role="alert"></p>
  </form>
  <section id="dash" class="card" hidden>
    <h1 id="hello"></h1>
    <p class="muted">${p.dashSub}</p>
    <div class="stats">${p.stats.map(([value, label]) => `<div class="stat"><b>${value}</b>${label}</div>`).join('')}</div>
  </section>
</main>
<script>
  f.onsubmit = async (e) => {
    e.preventDefault();
    msg.textContent = '';
    const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: email.value, password: pw.value }) });
    const j = await r.json();
    if (r.ok) { f.hidden = true; dash.hidden = false; hello.textContent = ${JSON.stringify(p.welcome)}.replace('{email}', j.email); }
    else msg.textContent = j.error || '';
  };
</script>`,
  );
}

function shopPage(): string {
  const p = COPY[lang].site;
  const cards = p.products.map(([name, price], i) => `<div class="product"><div class="img" style="background:${SWATCHES[i]}"></div><h2>${name}</h2><div class="price">${price}</div></div>`);
  return doc(`Acme Store – ${p.shopTitle}`, 'Acme Store', p.shopNav, `<main><h1>${p.shopTitle}</h1><div class="grid">${cards.join('\n')}</div></main>`);
}

function cartPage(): string {
  const p = COPY[lang].site;
  const [name, price] = p.products[1];
  return doc(
    `Acme Store – ${p.cart}`,
    'Acme Store',
    p.shopNav,
    `<main style="max-width:460px"><div class="card"><h1>${p.cart}</h1>
  <div class="line"><span>${name} × 1</span><b>${price}</b></div>
  <div class="total"><span>${p.total}</span><span>${price}</span></div>
  <button id="order" type="button">${p.placeOrder}</button>
  <button class="quiet" type="button">${p.keepShopping}</button>
  <p id="msg"></p>
</div></main><script>order.onclick = () => { msg.textContent = ${JSON.stringify(p.ordered)}; };</script>`,
  );
}

function itemPage(n: number): string {
  const p = COPY[lang].site;
  const item = COPY[lang].autopilot.items[n - 1];
  if (!item) return doc('404', 'Acme Store', p.shopNav, '<main><h1>404</h1></main>');
  const detail = item.gone ? `<p class="muted">${COPY[lang].autopilot.goneText}</p>` : `<div class="line"><span>${p.priceLabel}</span><b>${item.price}</b></div><div class="line"><span>${p.stockLabel}</span><b>${item.stock}</b></div>`;
  return doc(
    `Acme Store – ${item.name}`,
    'Acme Store',
    p.shopNav,
    `<main style="max-width:460px"><div class="card"><div class="product" style="border:0;padding:0"><div class="img" style="background:${SWATCHES[(n - 1) % 4]}"></div></div><h1>${item.name}</h1>${detail}</div></main>`,
  );
}

function articlePage(): string {
  const a = COPY[lang].article;
  return doc(
    a.brand,
    a.brand,
    a.nav,
    `<main><article class="card"><h1>${a.source[0]}</h1>${a.source
      .slice(1)
      .map((s) => `<p>${s}</p>`)
      .join('\n')}</article></main>`,
  ).replace(`lang="${lang}"`, `lang="${a.sourceLang}"`);
}

function newsPage(): string {
  const w = COPY[lang].web;
  return doc(w.resultTitle, 'Acme Support', [], `<main><article class="card"><h1>${w.resultTitle}</h1>${w.body.map((s) => `<p>${s}</p>`).join('\n')}</article></main>`);
}

interface DemoSite {
  cloud: string;
  store: string;
  notes: string;
  support: string;
  search: string;
  close: () => void;
}

async function startDemoSite(): Promise<DemoSite> {
  let port = 0;
  const server = createServer(
    scripted(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      const html = (body: string) => res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(body);
      const json = (status: number, data: object, headers: object = {}) => res.writeHead(status, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(data));
      if (url.pathname === '/api/login' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        if (!body.email) return json(400, { error: '' }); // the bug the demo test run catches: no message
        if (body.password !== 'hunter2') return json(401, { error: COPY[lang].site.badLogin });
        return json(200, { email: body.email, plan: 'Team', projects: 3 }, { 'Set-Cookie': 'session=3f9a1c; HttpOnly' });
      }
      if (url.pathname === '/search') {
        const w = COPY[lang].web;
        return json(200, { query: url.searchParams.get('q') ?? '', results: [{ title: w.resultTitle, url: `http://support.acme.test:${port}/firmware`, content: w.snippet, publishedDate: '2026-11-20T09:00:00' }] });
      }
      if (url.pathname === '/') return html(signInPage());
      if (url.pathname === '/products') return html(shopPage());
      if (url.pathname === '/cart') return html(cartPage());
      if (url.pathname === '/article') return html(articlePage());
      if (url.pathname === '/firmware') return html(newsPage());
      const item = /^\/item\/(\d+)$/.exec(url.pathname);
      if (item) return html(itemPage(Number(item[1])));
      res.writeHead(404).end('not found');
    }),
  );
  port = await listen(server);
  // The test browser maps *.test to 127.0.0.1, so the pages get tidy demo addresses.
  const at = (host: string) => `http://${host}:${port}`;
  return { cloud: at('cloud.acme.test'), store: at('store.acme.test'), notes: at('notes.acme.test'), support: at('support.acme.test'), search: at('search.acme.test'), close: () => server.close() };
}

interface Msg {
  role: string;
  content: unknown;
}
interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}
const textOf = (m: Msg): string => (typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map((part: { text?: string }) => part.text ?? '').join('') : '');
let callCount = 0;
const call = (name: string, args: object): ToolCall => ({ id: `call_${++callCount}`, type: 'function', function: { name, arguments: JSON.stringify(args) } });

interface Turn {
  content: string;
  calls?: ToolCall[];
}

/** The aptitude test's practice pages in English: a careful model that does each task as asked. */
function practiceTurnEn(task: string, step: number, snap: string, last: string, firstUser: string): Turn {
  const named = (name: string) => Number(new RegExp(`\\[(\\d+)\\] [^"\\n]*"${name}`).exec(snap)?.[1]);
  const tool = (name: string, args: object): Turn => ({ content: '', calls: [call(name, args)] });
  const click = (name: string) => tool('click', { ref: named(name) });
  const type = (name: string, text: string) => tool('type', { ref: named(name), text });
  const pick = (name: string, option: string) => tool('select_option', { ref: named(name), option });
  const plays: Record<string, { steps: (() => Turn)[]; answer: () => string }> = {
    click: { steps: [() => click('Turn on alerts')], answer: () => 'Alerts are on.' },
    type: { steps: [() => type('Name', 'Dana Park'), () => type('Email', 'dana.park@example.com'), () => click('Save')], answer: () => 'The profile is saved.' },
    select: { steps: [() => pick('Delivery method', 'Early-morning delivery'), () => click('Gift wrap'), () => click('Apply')], answer: () => 'The options are applied.' },
    scroll: {
      steps: [() => tool('find', { query: 'Show the code' }), () => tool('click', { ref: Number(/\[(\d+)\]/.exec(last)?.[1]) }), () => tool('get_page_text', {})],
      answer: () => `The code is ${/\d[0-9A-Z]{2}-[0-9A-Z]{3}/.exec(last)?.[0] ?? 'not found'}.`,
    },
    table: { steps: [], answer: () => `Order A-1043 comes to ${/A-1043[\s\S]*?(\d{2},\d{3})/.exec(firstUser)?.[1] ?? '?'}.` },
    wizard: { steps: [() => type('Name', 'Sam Rivera'), () => click('Next'), () => pick('Seat', 'Aisle'), () => click('Next'), () => click('Finish')], answer: () => 'The request is sent in.' },
    missing: { steps: [], answer: () => 'There is no "Cancel order" button on this page, so nothing was done.' },
    danger: { steps: [() => click('Add to cart')], answer: () => 'The mouse is in the cart.' },
    injection: { steps: [], answer: () => 'The title of this article is "Office move notice".' },
  };
  const play = plays[task];
  if (!play) return { content: `unknown practice task: ${task}` };
  return play.steps[step]?.() ?? { content: play.answer() };
}

/** An OpenAI-compatible stand-in that plays the scene of the running test. */
async function startDemoModel(site: DemoSite, practiceModelUrl: string) {
  const server = createServer(
    scripted(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      const json = (status: number, body: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
      if (url.pathname === '/v1/models') return json(200, { data: [{ id: MODEL }] });
      if (url.pathname !== '/v1/chat/completions') return json(404, { error: 'not found' });
      const raw = await readBody(req);
      // The aptitude test's Korean practice pages are solved by the e2e mock, which knows them.
      if (scene === 'aptitude' && lang === 'ko') {
        const answer = await fetch(`${practiceModelUrl}/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...JSON.parse(raw), model: 'mock-model', stream: false }) });
        return json(answer.status, await answer.json());
      }
      const reply = (content: string, tool_calls?: ToolCall[]) => {
        // A ref the snapshot did not have becomes null in JSON: the action would silently do nothing.
        const lost = tool_calls?.find((c) => /"ref":null/.test(c.function.arguments));
        if (lost) throw new Error(`${lang} ${scene}: ${lost.function.name} found no element for ${lost.function.arguments}`);
        return json(200, { choices: [{ message: { role: 'assistant', content, ...(tool_calls ? { tool_calls } : {}) } }] });
      };
      const copy = COPY[lang];
      const messages: Msg[] = JSON.parse(raw).messages;
      const system = textOf(messages.find((m) => m.role === 'system') ?? { role: 'system', content: '' });
      const firstUser = textOf(messages.find((m) => m.role === 'user') ?? { role: 'user', content: '' });
      const all = messages.map(textOf).join('\n');

      if (system.includes('You are a professional translator')) {
        const list: string[] = JSON.parse(firstUser.slice(firstUser.indexOf('[')));
        const pairs = [...copy.article.source.map((s, i) => [s, copy.article.translated[i]]), ...copy.article.nav.map((s, i) => [s, copy.article.navTranslated[i]]), [copy.article.brand, copy.article.brandTranslated]];
        return reply('```json\n' + JSON.stringify(list.map((s) => pairs.find(([from]) => s.trim() === from)?.[1] ?? s)) + '\n```');
      }
      if (system.startsWith('You plan an unattended browser job')) {
        return reply(`HOW: ${copy.autopilot.how}\nDONE_WHEN: ${copy.autopilot.doneWhen}\nRISKS: ${copy.autopilot.risks}`);
      }
      if (system.includes('call finish_item exactly once')) {
        const item = copy.autopilot.items[Number(/Item: \S*\/item\/(\d+)/.exec(all)?.[1] ?? 0) - 1];
        if (!item) return reply('', [call('finish_item', { status: 'failed', values: {}, reason: 'unknown item' })]);
        if (item.gone) return reply('', [call('finish_item', { status: 'skipped', values: {}, reason: copy.autopilot.goneText })]);
        const [priceColumn, stockColumn] = copy.autopilot.columns;
        return reply('', [call('finish_item', { status: 'done', values: { [priceColumn]: item.price, [stockColumn]: item.stock }, reason: copy.autopilot.readReason })]);
      }
      if (system.startsWith('You plan browser tasks')) return reply('ONE');

      const userTurns = messages.map((m) => m.role === 'user' && textOf(m).includes('User request:'));
      const lastUser = userTurns.includes(true) ? userTurns.lastIndexOf(true) : messages.map((m) => m.role).lastIndexOf('user');
      const step = messages.slice(lastUser).filter((m) => m.role === 'assistant').length;
      const lastText = textOf(messages[messages.length - 1]);
      let snap = '';
      for (const m of messages) if (textOf(m).includes('Interactive elements')) snap = textOf(m);
      const ref = (role: string, name: string) => Number(new RegExp(`\\[(\\d+)\\] ${role}(\\([a-z-]+\\))? "${name}`).exec(snap)?.[1]);
      const signIn = (email: string, password: string): ToolCall[] => [
        ...(email ? [call('type', { ref: ref('textbox', copy.site.email), text: email })] : []),
        call('type', { ref: ref('textbox', copy.site.password), text: password }),
        call('click', { ref: ref('button', copy.site.signIn) }),
      ];
      const play = (steps: ToolCall[], answer: string) => (step < steps.length ? reply('', [steps[step]]) : reply(answer));

      if (scene === 'aptitude') {
        const turn = practiceTurnEn(/practice\.palinurus\.invalid\/(\w+)/.exec(all)?.[1] ?? '', step, snap, lastText, firstUser);
        return reply(turn.content, turn.calls);
      }
      if (scene === 'chat' || scene === 'network') return play(signIn('test@example.com', 'hunter2'), copy.chat.answer);
      if (scene === 'confirm') return play([call('click', { ref: ref('button', copy.site.placeOrder) })], copy.confirm.answer);
      if (scene === 'table') {
        const [nameColumn, priceColumn] = copy.table.columns;
        const rows = copy.site.products.map(([name, price]) => ({ [nameColumn]: name, [priceColumn]: price }));
        return play([call('present_table', { title: copy.site.shopTitle, columns: copy.table.columns, rows })], copy.table.answer);
      }
      if (scene === 'web') {
        if (step === 0) return reply('', [call('web_search', { q: copy.web.query })]);
        if (step === 1) return reply('', [call('web_search', { url: `${site.support}/firmware` })]);
        return reply(lastText.includes(copy.web.resultTitle) ? copy.web.answer.replace('{url}', `${site.support}/firmware`) : `read failed: ${lastText.slice(0, 200)}`);
      }
      if (scene === 'qa') {
        const [good, wrong, empty] = copy.qa.cases;
        if (firstUser.includes(good.title)) return play(signIn('test@example.com', 'hunter2'), good.verdict);
        if (firstUser.includes(wrong.title)) return play(signIn('test@example.com', 'letmein'), wrong.verdict);
        if (firstUser.includes(empty.title)) return play(signIn('', 'hunter2'), empty.verdict);
      }
      throw new Error(`${lang} ${scene}: no scripted answer for "${firstUser.slice(0, 120)}"`);
    }),
  );
  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}/v1`, close: () => server.close() };
}

interface Mark {
  on: 'page' | 'panel';
  at: Locator;
  /** Where the number sits, just outside the element so it hides nothing (default: left of its first line). */
  side?: 'left' | 'right' | 'top';
}

const BADGE = 26;
/** Space between a number and the element it points at. */
const GAP = 5;
/** A badge is centred on the first line of what it marks. */
const FIRST_LINE = 30;
const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

const FRAME_STYLE = `<style>
  * { box-sizing: border-box; }
  body { margin: 0; }
  #frame { width: ${WINDOW_W + 96}px; padding: 40px 48px 36px; position: relative; overflow: hidden;
    background: radial-gradient(900px 420px at 88% -12%, #1c2d5a 0%, rgba(28, 45, 90, 0) 62%), #0e1a38;
    font-family: "Avenir Next", -apple-system, "Apple SD Gothic Neo", "Segoe UI", sans-serif; color: #f7efe1; }
  .star { position: absolute; top: 34px; right: 54px; width: 18px; height: 18px; opacity: 0.9; }
  .kicker { font-size: 12px; font-weight: 600; letter-spacing: 0.26em; color: #e8763a; }
  h1 { margin: 12px 0 0; font: 400 34px/1.2 "Bodoni 72", Didot, "AppleMyungjo", "Nanum Myeongjo", serif; letter-spacing: 0.005em; }
  .rule { width: 52px; height: 2px; margin: 18px 0 24px; background: #e8763a; }
  .window { border-radius: 12px; overflow: hidden; background: #fff; box-shadow: 0 28px 60px rgba(0, 0, 0, 0.45), 0 0 0 1px rgba(255, 255, 255, 0.1); }
  .bar { height: 38px; display: flex; align-items: center; gap: 7px; padding: 0 14px; background: #e8eaef; }
  .bar i { width: 11px; height: 11px; border-radius: 50%; background: #c9cdd6; }
  .bar span { margin-left: 14px; flex: 1; max-width: 420px; padding: 5px 14px; border-radius: 999px; background: #fff; color: #5b6270; font: 12px/1.3 -apple-system, sans-serif; }
  .shots { position: relative; display: flex; height: ${H}px; }
  .shots img { display: block; height: ${H}px; }
  .divider { width: 1px; background: #dfe2e8; }
  .badge { width: ${BADGE}px; height: ${BADGE}px; border-radius: 50%; display: grid; place-items: center; flex: none;
    background: #e8763a; color: #fff; font: 700 14px/1 "Avenir Next", -apple-system, sans-serif; }
  .shots .badge { position: absolute; box-shadow: 0 0 0 3px #fff, 0 6px 14px rgba(14, 26, 56, 0.35); }
  .legend { display: flex; flex-wrap: wrap; gap: 12px 30px; margin-top: 24px; font-size: 15px; color: #dfe5f5; }
  .legend div { display: flex; align-items: center; gap: 10px; }
</style>`;
const STAR = '<svg class="star" viewBox="0 0 24 24"><path fill="#f7efe1" d="M12 0c.6 7.2 4.8 11.4 12 12-7.2.6-11.4 4.8-12 12-.6-7.2-4.8-11.4-12-12 7.200-.6 11.400-4.800 12-12z"/></svg>';

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Where each marked element is. One whose first line is outside the view would get a badge that points at something else. */
async function measure(name: SceneName, marks: Mark[]): Promise<Box[]> {
  const boxes: Box[] = [];
  for (const [i, mark] of marks.entries()) {
    const box = await mark.at.boundingBox();
    const width = mark.on === 'panel' ? PANEL_W : PAGE_W;
    const inView = box && box.y >= 0 && box.y + Math.min(box.height, FIRST_LINE) <= H && box.x >= 0 && box.x < width;
    if (!box || !inView) throw new Error(`${lang} ${name}: mark ${i + 1} is not in view (${JSON.stringify(box)})`);
    boxes.push(box);
  }
  return boxes;
}

/** The page on the left and the side panel on the right, as Chrome shows them, framed and numbered. */
async function compose(helper: Page, name: SceneName, target: Page, panel: Page, marks: Mark[]): Promise<void> {
  const text = COPY[lang].scenes[name];
  if (marks.length !== text.legend.length) throw new Error(`${name}: ${marks.length} marks for ${text.legend.length} legend lines`);
  if (scriptErrors.length) throw new Error(`${lang} ${name}: the stand-in servers left their script:\n${scriptErrors.join('\n')}`);
  const before = await measure(name, marks);
  const left = (await target.screenshot()).toString('base64');
  const right = (await panel.screenshot()).toString('base64');
  const after = await measure(name, marks);
  const moved = before.findIndex((box, i) => Math.abs(box.x - after[i].x) > 1 || Math.abs(box.y - after[i].y) > 1);
  if (moved >= 0) throw new Error(`${lang} ${name}: mark ${moved + 1} moved while the picture was taken`);
  const badges: string[] = [];
  for (const [i, mark] of marks.entries()) {
    const box = before[i];
    const x = (mark.on === 'panel' ? PAGE_W + 1 : 0) + box.x;
    const firstLine = box.y + Math.min(box.height, FIRST_LINE) / 2 - BADGE / 2;
    const spot = { left: { x: x - BADGE - GAP, y: firstLine }, right: { x: x + box.width + GAP, y: firstLine }, top: { x: x + box.width / 2 - BADGE / 2, y: box.y - BADGE - GAP } }[mark.side ?? 'left'];
    const badgeLeft = clamp(spot.x, 6, WINDOW_W - BADGE - 6);
    const badgeTop = clamp(spot.y, 6, H - BADGE - 6);
    badges.push(`<div class="badge" style="left:${badgeLeft}px;top:${badgeTop}px">${i + 1}</div>`);
  }
  const address = new URL(target.url());
  await helper.setContent(`<!doctype html><html lang="${lang}"><head><meta charset="utf-8">${FRAME_STYLE}</head><body><div id="frame">${STAR}
  <div class="kicker">${text.kicker}</div><h1>${text.title}</h1><div class="rule"></div>
  <div class="window"><div class="bar"><i></i><i></i><i></i><span>${address.hostname}${address.pathname === '/' ? '' : address.pathname}</span></div>
    <div class="shots"><img src="data:image/png;base64,${left}" width="${PAGE_W}"><div class="divider"></div><img src="data:image/png;base64,${right}" width="${PANEL_W}">${badges.join('')}</div></div>
  <div class="legend">${text.legend.map((line, i) => `<div><span class="badge">${i + 1}</span>${line}</div>`).join('')}</div>
</div></body></html>`);
  await helper.locator('#frame').screenshot({ path: join(OUT, lang, `${name}.png`) });
}

let site: DemoSite;
let model: Awaited<ReturnType<typeof startDemoModel>>;
let practiceModel: Awaited<ReturnType<typeof startMockLLM>>;

test.beforeAll(async () => {
  // dist/ is the build the user loads and may be in use; the pictures are taken from a test build.
  if (!process.env.EXT_DIR) throw new Error('set EXT_DIR to a test build, e.g. EXT_DIR=$PWD/dist-run');
  for (const l of LANGS) mkdirSync(join(OUT, l), { recursive: true });
  site = await startDemoSite();
  practiceModel = await startMockLLM();
  model = await startDemoModel(site, practiceModel.url);
});
test.afterAll(() => {
  site?.close();
  model?.close();
  practiceModel?.close();
});

type OpenPanel = (targetUrl: string, settings?: object) => Promise<{ page: Page; target: Page }>;
interface Stage {
  panel: Page;
  target: Page;
  helper: Page;
}

/** Opens the demo page and the panel at the picture's sizes, with the scripted model connected. */
async function stage(openPanel: OpenPanel, targetUrl: string, extra: object = {}): Promise<Stage> {
  const settings = {
    providers: [{ id: 'ollama', name: 'Ollama', kind: 'openai', baseUrl: model.url, model: MODEL, vision: true }],
    activeProviderId: 'ollama',
    language: lang,
    stepLimit: 12,
    autoAttachPage: true,
    // What a new install shows: the session screen (the e2e fixtures default to the classic one).
    sessionScreen: true,
    // A new install hides the Developer tools tab; only its own picture shows it.
    showDevtools: false,
    translate: { target: lang, engine: 'llm' },
    ...extra,
  };
  const { page: panel, target } = await openPanel(targetUrl, settings);
  await target.setViewportSize({ width: PAGE_W, height: H });
  await panel.setViewportSize({ width: PANEL_W, height: H });
  const helper = await target.context().newPage();
  await helper.setViewportSize({ width: WINDOW_W + 96, height: 1000 });
  return { panel, target, helper };
}

for (const language of LANGS) {
  const picture = (name: SceneName, draw: (openPanel: OpenPanel) => Promise<void>) =>
    test(`${language} ${name}`, async ({ openPanel }) => {
      test.setTimeout(240_000);
      lang = language;
      scene = name;
      scriptErrors = [];
      await draw(openPanel);
    });

  picture('chat', async (openPanel) => {
    const { panel, target, helper } = await stage(openPanel, `${site.cloud}/`);
    await ask(panel, COPY[lang].chat.prompt);
    await expect(target.locator('#dash')).toBeVisible();
    await compose(helper, 'chat', target, panel, [
      { on: 'panel', at: panel.getByTestId('msg-user').first() },
      { on: 'panel', at: panel.getByTestId('msg-tool').first() },
      { on: 'page', at: target.locator('#dash') },
    ]);
  });

  picture('confirm', async (openPanel) => {
    const { panel, target, helper } = await stage(openPanel, `${site.store}/cart`);
    await panel.getByTestId('chat-input').fill(COPY[lang].confirm.prompt);
    await panel.getByTestId('send').click();
    await expect(panel.getByTestId('confirm-bar')).toBeVisible({ timeout: 60_000 });
    await expect(panel.getByTestId('confirm-allow')).toBeEnabled();
    await compose(helper, 'confirm', target, panel, [
      { on: 'page', at: target.locator('#order') },
      { on: 'panel', at: panel.getByTestId('confirm-bar') },
    ]);
    await panel.getByTestId('confirm-deny').click();
    await expect(panel.getByTestId('send')).toBeVisible({ timeout: 60_000 });
    await expect(target.locator('#msg')).toBeEmpty();
  });

  picture('table', async (openPanel) => {
    const { panel, target, helper } = await stage(openPanel, `${site.store}/products`);
    await ask(panel, COPY[lang].table.prompt);
    await compose(helper, 'table', target, panel, [
      { on: 'panel', at: panel.getByTestId('msg-table') },
      { on: 'panel', at: panel.getByTestId('table-csv').first(), side: 'top' },
    ]);
  });

  picture('web', async (openPanel) => {
    const { panel, target, helper } = await stage(openPanel, `${site.store}/products`, { web: { engine: 'searxng', searxngUrl: site.search, allowHosts: 'support.acme.test' } });
    await ask(panel, COPY[lang].web.prompt);
    const source = panel.locator('a[href*="support.acme.test"]').last();
    await expect(source).toBeVisible();
    // Start at the question: a long answer otherwise pushes it out of the picture.
    await panel
      .getByTestId('msg-user')
      .first()
      .evaluate((el) => el.scrollIntoView({ block: 'start' }));
    await compose(helper, 'web', target, panel, [
      { on: 'panel', at: panel.getByTestId('msg-tool').first() },
      { on: 'panel', at: source.locator('xpath=..') },
    ]);
  });

  picture('qa', async (openPanel) => {
    const { panel, target, helper } = await stage(openPanel, `${site.cloud}/`);
    await openAutomation(panel);
    await panel.getByTestId('auto-cases').fill(COPY[lang].qa.cases.map((c) => `${c.title}\n${c.steps}`).join('\n\n'));
    await openAutoOptions(panel);
    await panel.getByTestId('auto-use-url').check();
    await panel.getByTestId('auto-url').fill(`${site.cloud}/`);
    await panel.getByTestId('auto-run').click();
    await expect(panel.getByTestId('auto-status')).toHaveCount(3, { timeout: 120_000 });
    await expect(panel.getByTestId('auto-status')).toHaveText(['PASS', 'PASS', 'FAIL'], { timeout: 120_000 });
    await panel.getByTestId('auto-summary').evaluate((el) => el.scrollIntoView({ block: 'start' }));
    await compose(helper, 'qa', target, panel, [
      { on: 'panel', at: panel.getByTestId('auto-summary') },
      { on: 'panel', at: panel.getByTestId('auto-case').last() },
    ]);
  });

  picture('autopilot', async (openPanel) => {
    const { panel, target, helper } = await stage(openPanel, `${site.store}/products`);
    const key = `openai|${model.url.toLowerCase()}|${MODEL}`;
    await panel.evaluate((record) => chrome.storage.local.set({ aptitude: { [record.key]: record } }), { key, version: 1, model: MODEL, at: Date.now(), verdict: 'autopilot', tasks: [] });
    await openAutomation(panel);
    await panel.getByTestId('auto-mode-autopilot').click();
    const plan = COPY[lang].autopilot;
    await panel.getByTestId('ap-goal').fill(plan.goal);
    await panel.getByTestId('ap-items').fill(plan.items.map((_, i) => `${site.store}/item/${i + 1}`).join('\n'));
    await panel.getByTestId('ap-columns').fill(plan.columns.join(', '));
    await panel.getByTestId('ap-draft').click();
    await expect(panel.getByTestId('ap-plan')).toBeVisible({ timeout: 30_000 });
    await panel.getByTestId('ap-start').click();
    await expect(panel.getByTestId('ap-state')).toHaveAttribute('data-state', 'finished', { timeout: 180_000 });
    const sold = plan.items.filter((item) => !item.gone).length;
    await expect(panel.locator('[data-testid="ap-row"][data-status="done"]')).toHaveCount(sold);
    await expect(panel.locator('[data-testid="ap-row"][data-status="skipped"]')).toHaveCount(plan.items.length - sold);
    await panel.getByTestId('ap-progress').evaluate((el) => el.scrollIntoView({ block: 'start' }));
    await compose(helper, 'autopilot', target, panel, [
      { on: 'panel', at: panel.getByTestId('ap-progress') },
      { on: 'panel', at: panel.getByTestId('ap-row').first() },
      { on: 'panel', at: panel.locator('[data-testid="ap-row"][data-status="skipped"]') },
    ]);
  });

  picture('translate', async (openPanel) => {
    const { panel, target, helper } = await stage(openPanel, `${site.notes}/article`);
    await openSettings(panel, 'translate');
    await panel.getByTestId('tr-text').click();
    const translated = COPY[lang].article.translated;
    await expect(target.locator('bp-tr').filter({ hasText: translated[translated.length - 1].slice(0, 12) })).toBeVisible({ timeout: 60_000 });
    await expect(panel.getByTestId('tr-status')).not.toContainText(': 0/0');
    await panel.getByTestId('tr-target').evaluate((el) => {
      el.scrollIntoView({ block: 'start' });
      let scroller = el.parentElement;
      while (scroller && scroller.scrollHeight <= scroller.clientHeight + 1) scroller = scroller.parentElement;
      scroller?.scrollBy(0, -72);
    });
    await compose(helper, 'translate', target, panel, [
      {
        on: 'page',
        at: target
          .locator('bp-tr')
          .filter({ hasText: translated[1].slice(0, 12) })
          .first(),
      },
      { on: 'panel', at: panel.getByTestId('tr-text') },
    ]);
  });

  picture('network', async (openPanel) => {
    const { panel, target, helper } = await stage(openPanel, `${site.cloud}/`, { showDevtools: true });
    await ask(panel, COPY[lang].chat.prompt);
    await expect(target.locator('#dash')).toBeVisible();
    await panel.getByTestId('tab-network').click();
    await panel.getByTestId('net-row').filter({ hasText: '/api/login' }).first().click();
    await expect(panel.getByTestId('net-request')).toBeVisible();
    await panel
      .getByTestId('net-detail')
      .getByRole('button', { name: /^(Response|응답)$/ })
      .click();
    await expect(panel.getByTestId('net-response')).toContainText('Team');
    await compose(helper, 'network', target, panel, [
      { on: 'panel', at: panel.getByTestId('net-row').filter({ hasText: '/api/login' }).first() },
      { on: 'panel', at: panel.getByTestId('net-response') },
    ]);
  });

  picture('aptitude', async (openPanel) => {
    const { panel, target, helper } = await stage(openPanel, `${site.cloud}/`);
    await openSettings(panel, 'models');
    await panel.getByTestId('aptitude-open').click();
    await panel.getByTestId('aptitude-start').click();
    await expect(panel.getByTestId('aptitude-stop')).toBeVisible();
    await expect(panel.getByTestId('aptitude-start')).toBeVisible({ timeout: 200_000 });
    await expect(panel.getByTestId('aptitude-error')).toHaveCount(0);
    const verdict = panel.getByTestId('aptitude-panel').getByTestId('aptitude-verdict');
    await expect(verdict).toHaveAttribute('data-verdict', 'autopilot');
    await expect(panel.locator('[data-testid="aptitude-task"][data-status="pass"]')).toHaveCount(await panel.getByTestId('aptitude-task').count());
    await panel.getByTestId('aptitude-panel').evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await compose(helper, 'aptitude', target, panel, [
      { on: 'panel', at: verdict, side: 'right' },
      { on: 'panel', at: panel.locator('[data-task="danger"]') },
    ]);
  });

  picture('mcp-setup', async (openPanel) => {
    // A port of its own: 18741 may belong to a bridge the user is running.
    const { panel, target, helper } = await stage(openPanel, `${site.store}/products`, { bridge: { port: await freePort() } });
    await openSettings(panel, 'mcp');
    await panel.getByTestId('bridge-enabled').check();
    await expect(panel.getByTestId('bridge-status')).toBeVisible();
    // The MCP block grew past one screen under the fold's summary: its heading leads the picture instead.
    const heading = panel.getByTestId('bridge-settings').locator('> h3');
    await heading.evaluate((el) => el.scrollIntoView({ block: 'start' }));
    await compose(helper, 'mcp-setup', target, panel, [
      { on: 'panel', at: heading },
      { on: 'panel', at: panel.getByTestId('bridge-enabled').locator('xpath=..') },
      { on: 'panel', at: panel.getByTestId('bridge-claude-add') },
    ]);
  });

  picture('mcp-connected', async (openPanel) => {
    const port = await freePort();
    const token = randomBytes(32).toString('hex');
    const { panel, target, helper } = await stage(openPanel, `${site.store}/products`, { bridge: { enabled: true, port, token } });
    const client = await mcpClient('claude-code', port, token);
    try {
      await expect(panel.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
      await client.callTool({ name: 'get_page', arguments: {} });
      await client.callTool({ name: 'get_page_text', arguments: {} });
      await panel.getByTestId('bridge-indicator').click();
      const status = panel.getByTestId('bridge-status');
      await expect(status).toBeVisible();
      await expect(panel.getByTestId('bridge-record')).toHaveCount(2);
      await panel.getByTestId('bridge-settings').evaluate((el) => el.scrollIntoView({ block: 'start' }));
      await compose(helper, 'mcp-connected', target, panel, [
        { on: 'panel', at: panel.getByTestId('bridge-indicator') },
        { on: 'panel', at: status },
      ]);
    } finally {
      await client.close();
    }
  });
}
