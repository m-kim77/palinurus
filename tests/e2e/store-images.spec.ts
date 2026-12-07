/**
 * Opt-in Chrome Web Store images: STORE_IMAGES=1 npx playwright test store-images
 * Writes five 1280×800 screenshots (page on the left, side panel on the right) and the
 * 440×280 small promo tile to store/images/. The model is a scripted stand-in that
 * answers in English, so the pictures show the real extension UI with tidy prompts.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Page } from '@playwright/test';
import { ask, expect, test } from './fixtures';

test.skip(!process.env.STORE_IMAGES, 'set STORE_IMAGES=1');
const OUT = join(import.meta.dirname, '../../store/images');
const PAGE_W = 859;
const PANEL_W = 420;
const H = 800;

const readBody = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data));
  });
const listen = (server: Server) =>
  new Promise<string>((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));

const STYLE = `<style>
  * { box-sizing: border-box; }
  body { margin: 0; font: 15px/1.5 -apple-system, "Segoe UI", Roboto, "Apple SD Gothic Neo", sans-serif; color: #1d2129; background: #f5f6f8; }
  header { display: flex; align-items: center; gap: 10px; padding: 14px 28px; background: #fff; border-bottom: 1px solid #e3e5ea; font-weight: 700; font-size: 17px; }
  header i { width: 22px; height: 22px; border-radius: 6px; background: linear-gradient(135deg, #4f7cff, #7a5cff); }
  header nav { margin-left: auto; display: flex; gap: 22px; font-weight: 500; font-size: 14px; color: #5b6270; }
  main { max-width: 760px; margin: 40px auto; padding: 0 28px; }
  .card { background: #fff; border: 1px solid #e3e5ea; border-radius: 14px; padding: 32px; }
  h1 { margin: 0 0 18px; font-size: 26px; }
  label { display: block; margin: 14px 0 6px; font-weight: 600; font-size: 14px; }
  input { width: 100%; padding: 11px 12px; border: 1px solid #cfd3da; border-radius: 9px; font-size: 15px; }
  button { margin-top: 22px; width: 100%; padding: 12px; border: 0; border-radius: 9px; background: #4f6bff; color: #fff; font-size: 15px; font-weight: 600; }
  #msg { min-height: 22px; margin: 12px 0 0; color: #d92d20; font-weight: 600; }
  .stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 14px; margin-top: 18px; }
  .stat { background: #f5f6f8; border-radius: 10px; padding: 16px; } .stat b { display: block; font-size: 24px; }
  .grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 16px; }
  .product { background: #fff; border: 1px solid #e3e5ea; border-radius: 14px; padding: 18px; }
  .product .img { height: 120px; border-radius: 10px; margin-bottom: 12px; }
  .product h2 { margin: 0; font-size: 16px; } .price { color: #4f6bff; font-weight: 700; font-size: 18px; }
  article p { font-size: 16px; line-height: 1.75; }
</style>`;

const SIGN_IN = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Acme Cloud – Sign in</title>${STYLE}</head><body>
<header><i></i>Acme Cloud<nav><span>Docs</span><span>Pricing</span><span>Status</span></nav></header>
<main style="max-width:460px">
  <form id="f" class="card" novalidate>
    <h1>Sign in</h1>
    <label for="email">Email</label><input id="email" type="email" autocomplete="off">
    <label for="pw">Password</label><input id="pw" type="password">
    <button type="submit">Sign in</button>
    <p id="msg" role="alert"></p>
  </form>
  <section id="dash" class="card" hidden>
    <h1>Welcome back, <span id="who"></span></h1>
    <p style="color:#5b6270;margin:0">Here is what happened in your workspace this week.</p>
    <div class="stats"><div class="stat"><b>3</b>projects</div><div class="stat"><b>12</b>deployments</div><div class="stat"><b>99.98%</b>uptime</div></div>
  </section>
</main>
<script>
  f.onsubmit = async (e) => {
    e.preventDefault();
    msg.textContent = '';
    const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: email.value, password: pw.value }) });
    const j = await r.json();
    if (r.ok) { f.hidden = true; dash.hidden = false; who.textContent = j.email; document.title = 'Acme Cloud – Dashboard'; }
    else msg.textContent = j.error || '';
  };
</script></body></html>`;

const PRODUCTS = [
  ['Wireless Mouse', '$24.99', '#dfe7ff'],
  ['USB-C Hub, 7-in-1', '$39.00', '#ffe6da'],
  ['Mechanical Keyboard', '$89.00', '#dcf5e6'],
  ['27" 4K Monitor', '$219.00', '#efe3ff'],
];
const SHOP = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Acme Store – Accessories</title>${STYLE}</head><body>
<header><i></i>Acme Store<nav><span>New</span><span>Deals</span><span>Cart (0)</span></nav></header>
<main><h1>Desk accessories</h1><div class="grid">
${PRODUCTS.map(([name, price, color]) => `<div class="product"><div class="img" style="background:${color}"></div><h2>${name}</h2><div class="price">${price}</div></div>`).join('\n')}
</div></main></body></html>`;

const ARTICLE_KO: [string, string][] = [
  ['서울의 가을, 한강 공원에서 보내는 하루', 'Autumn in Seoul: a day at the Han River parks'],
  ['10월이 되면 한강 공원은 산책과 자전거를 즐기는 시민들로 붐빈다. 선선한 바람과 맑은 하늘 덕분에 1년 중 야외 활동을 하기 가장 좋은 때다.', 'In October the Han River parks fill up with people out for walks and bike rides. Cool breezes and clear skies make it the best time of year to be outdoors.'],
  ['여의도 공원에서 반포 대교까지는 자전거로 약 30분이 걸린다. 해가 질 무렵에는 무지개 분수 쇼가 열려 많은 관광객이 모인다.', 'Cycling from Yeouido Park to Banpo Bridge takes about 30 minutes. Around sunset the Moonlight Rainbow Fountain show draws a crowd of visitors.'],
  ['공원 곳곳의 편의점에서는 라면과 간식을 살 수 있어, 돗자리를 펴고 강을 바라보며 저녁을 먹는 사람들이 많다.', 'Convenience stores throughout the parks sell ramen and snacks, so many people spread out a mat and have dinner looking out over the river.'],
];
const NAV_KO: [string, string][] = [
  ['서울 여행 노트', 'Seoul Travel Notes'],
  ['여행', 'Trips'],
  ['맛집', 'Food'],
  ['축제', 'Festivals'],
];
const ARTICLE = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>서울 여행 노트</title>${STYLE}</head><body>
<header><i></i>서울 여행 노트<nav><span>여행</span><span>맛집</span><span>축제</span></nav></header>
<main><article class="card"><h1>${ARTICLE_KO[0][0]}</h1>${ARTICLE_KO.slice(1).map(([ko]) => `<p>${ko}</p>`).join('\n')}</article></main>
</body></html>`;

async function startDemoSite() {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const html = (body: string) => res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(body);
    if (url.pathname === '/api/login' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      await new Promise((r) => setTimeout(r, 120));
      const json = (status: number, data: object, headers: object = {}) =>
        res.writeHead(status, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(data));
      if (!body.email) return json(400, { error: '' }); // the bug the demo test run catches: no message
      if (body.password !== 'hunter2') return json(401, { error: 'Incorrect email or password.' });
      return json(200, { email: body.email, plan: 'Team', projects: 3 }, { 'Set-Cookie': 'session=3f9a1c; HttpOnly' });
    }
    if (url.pathname === '/') return html(SIGN_IN);
    if (url.pathname === '/products') return html(SHOP);
    if (url.pathname === '/article') return html(ARTICLE);
    res.writeHead(404).end('not found');
  });
  const port = new URL(await listen(server)).port;
  // The test browser maps *.test to 127.0.0.1, so the pages get tidy demo addresses.
  return { cloud: `http://cloud.acme.test:${port}`, store: `http://store.acme.test:${port}`, notes: `http://seoul-notes.test:${port}`, close: () => server.close() };
}

type Msg = { role: string; content: unknown };
const textOf = (m: Msg) => (typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map((p: any) => p.text ?? '').join('') : '');
let callN = 0;
const call = (name: string, args: object) => ({ id: `call_${++callN}`, type: 'function', function: { name, arguments: JSON.stringify(args) } });

/** An OpenAI-compatible stand-in that plays the scripted runs below. */
async function startDemoModel() {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const json = (status: number, body: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (url.pathname === '/v1/models') return json(200, { data: [{ id: 'qwen3-vl:8b' }] });
    if (url.pathname !== '/v1/chat/completions') return json(404, { error: 'not found' });
    const reply = (content: string, tool_calls?: object[]) => json(200, { choices: [{ message: { role: 'assistant', content, ...(tool_calls ? { tool_calls } : {}) } }] });
    const messages: Msg[] = JSON.parse(await readBody(req)).messages;
    const system = textOf(messages.find((m) => m.role === 'system') ?? { role: 'system', content: '' });
    const firstUser = textOf(messages.find((m) => m.role === 'user')!);

    if (system.includes('You are a professional translator')) {
      const list: string[] = JSON.parse(firstUser.slice(firstUser.indexOf('[')));
      return reply('```json\n' + JSON.stringify(list.map((s) => [...ARTICLE_KO, ...NAV_KO].find(([ko]) => s.trim() === ko)?.[1] ?? s)) + '\n```');
    }
    if (system.startsWith('You plan browser tasks')) return reply('ONE');

    const userTurns = messages.map((m) => m.role === 'user' && textOf(m).includes('User request:'));
    const lastUser = userTurns.includes(true) ? userTurns.lastIndexOf(true) : messages.map((m) => m.role).lastIndexOf('user');
    const step = messages.slice(lastUser).filter((m) => m.role === 'assistant').length;
    let snap = '';
    for (const m of messages) if (textOf(m).includes('Interactive elements')) snap = textOf(m);
    const ref = (role: string, name: string) => Number(new RegExp(`\\[(\\d+)\\] ${role}(\\([a-z-]+\\))? "${name}`).exec(snap)?.[1]);
    const signIn = (email: string, password: string) =>
      [
        email && call('type', { ref: ref('textbox', 'Email'), text: email }),
        call('type', { ref: ref('textbox', 'Password'), text: password }),
        call('click', { ref: ref('button', 'Sign in') }),
      ].filter(Boolean) as object[];

    if (firstUser.includes('Sign in with the demo account')) {
      const steps = signIn('test@example.com', 'hunter2');
      if (step < steps.length) return reply('', [steps[step]]);
      return reply('Signed in. The dashboard says **"Welcome back, test@example.com"** and shows 3 projects, 12 deployments and 99.98% uptime this week.');
    }
    if (firstUser.includes('products on this page')) {
      if (step === 0) return reply('', [call('present_table', { title: 'Desk accessories', columns: ['Product', 'Price'], rows: PRODUCTS.map(([Product, Price]) => ({ Product, Price })) })]);
      return reply('The page lists 4 products, from $24.99 to $219.00. Copy the table as CSV or Markdown with the buttons above it.');
    }
    if (firstUser.includes('valid account')) {
      const steps = signIn('test@example.com', 'hunter2');
      if (step < steps.length) return reply('', [steps[step]]);
      return reply('The dashboard opened with "Welcome back, test@example.com".\nResult: PASS');
    }
    if (firstUser.includes('Wrong password')) {
      const steps = signIn('test@example.com', 'letmein');
      if (step < steps.length) return reply('', [steps[step]]);
      return reply('"Incorrect email or password." appeared under the form and the user stayed on the sign-in page.\nResult: PASS');
    }
    if (firstUser.includes('Empty email')) {
      const steps = signIn('', 'hunter2');
      if (step < steps.length) return reply('', [steps[step]]);
      return reply('No "Email is required" message appeared. The form was sent with an empty email and the server answered 400.\nResult: FAIL - the required-field message is missing');
    }
    return reply('OK');
  });
  const url = await listen(server);
  return { url: `${url}/v1`, close: () => server.close() };
}

const CASES = `Sign in with a valid account
Sign in as test@example.com with the password hunter2.
Expected: the dashboard says "Welcome back".

Wrong password shows an error
Sign in as test@example.com with the password letmein.
Expected: an error message appears and the user stays on the sign-in page.

Empty email is rejected
Leave the email empty, enter the password hunter2 and press Sign in.
Expected: "Email is required" is shown.`;

/** The page on the left, the side panel on the right, like Chrome shows them. */
async function compose(helper: Page, name: string, target: Page, panel: Page) {
  const left = (await target.screenshot()).toString('base64');
  const right = (await panel.screenshot()).toString('base64');
  await helper.setContent(
    `<body style="margin:0;display:flex;width:1280px;height:${H}px;overflow:hidden;background:#fff">` +
      `<img src="data:image/png;base64,${left}" style="width:${PAGE_W}px;height:${H}px">` +
      `<div style="width:1px;background:#dfe2e8"></div>` +
      `<img src="data:image/png;base64,${right}" style="width:${PANEL_W}px;height:${H}px"></body>`,
  );
  await helper.screenshot({ path: join(OUT, `screenshot-${name}.png`) });
}

test('store screenshots', async ({ context, openPanel }) => {
  test.setTimeout(180_000);
  mkdirSync(OUT, { recursive: true });
  const site = await startDemoSite();
  const model = await startDemoModel();
  const settings = {
    providers: [
      { id: 'ollama', name: 'Ollama', kind: 'openai', baseUrl: model.url, model: 'qwen3-vl:8b', vision: true },
      { id: 'gemini', name: 'Google Gemini', kind: 'openai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-flash-latest' },
    ],
    activeProviderId: 'ollama',
    language: 'en',
    stepLimit: 10,
    autoAttachPage: true,
    confirmRisky: false,
    translate: { target: 'en' },
  };
  const { page: panel, target } = await openPanel(`${site.cloud}/`, settings);
  await target.setViewportSize({ width: PAGE_W, height: H });
  await panel.setViewportSize({ width: PANEL_W, height: H });
  const helper = await context.newPage();
  await helper.setViewportSize({ width: 1280, height: H });

  // 1) Chat: the AI signs in on the page.
  await ask(panel, 'Sign in with the demo account test@example.com / hunter2 and tell me what the dashboard shows.');
  await expect(target.locator('#dash')).toBeVisible();
  await compose(helper, '1-chat', target, panel);

  // 2) Network log of what that run caused.
  await panel.getByTestId('tab-network').click();
  await panel.getByTestId('net-row').filter({ hasText: '/api/login' }).first().click();
  await expect(panel.getByTestId('net-request')).toBeVisible();
  await panel.getByTestId('net-detail').getByRole('button', { name: 'Response', exact: true }).click();
  await expect(panel.getByTestId('net-response')).toContainText('Team');
  await compose(helper, '2-network', target, panel);

  // 3) Plain-language test cases with PASS/FAIL and evidence.
  await panel.getByTestId('tab-auto').click();
  await panel.getByTestId('auto-cases').fill(CASES);
  await panel.getByTestId('auto-use-url').check();
  await panel.getByTestId('auto-url').fill(`${site.cloud}/`);
  await panel.getByTestId('auto-run').click();
  await expect(panel.getByTestId('auto-summary')).toContainText('FAIL 1', { timeout: 120_000 });
  await panel.getByTestId('auto-summary').evaluate((e) => e.scrollIntoView({ block: 'start' }));
  await compose(helper, '3-automation', target, panel);

  // 4) Extracting a table from a page.
  await panel.getByTestId('tab-chat').click();
  await panel.getByTestId('new-chat').click();
  await target.goto(`${site.store}/products`);
  await ask(panel, 'List the products on this page with their prices as a table.');
  await compose(helper, '4-table', target, panel);

  // 5) Page translation in place.
  await target.goto(`${site.notes}/article`);
  await panel.getByTestId('tab-settings').click();
  await panel.getByTestId('settings-nav-translate').click();
  await panel.getByTestId('tr-text').click();
  await expect(target.locator('bp-tr').filter({ hasText: 'Han River' }).first()).toBeVisible();
  await expect(target.locator('bp-tr').filter({ hasText: 'dinner' })).toBeVisible();
  // The panel's counter catches up a moment after the page.
  await expect(panel.getByTestId('tr-status')).not.toContainText(': 0/0');
  await compose(helper, '5-translate', target, panel);

  site.close();
  model.close();
});

test('small promo tile', async ({ page }) => {
  mkdirSync(OUT, { recursive: true });
  const icon = readFileSync(join(import.meta.dirname, '../../public/icons/icon.svg'), 'utf8').replace('<svg ', '<svg width="112" height="112" ');
  await page.setViewportSize({ width: 440, height: 280 });
  await page.setContent(`<body style="margin:0"><div style="width:440px;height:280px;display:flex;align-items:center;gap:22px;padding:0 34px;box-sizing:border-box;
    background:linear-gradient(135deg,#1d2129 0%,#2b2f3a 100%);font-family:-apple-system,'Segoe UI',Roboto,sans-serif;color:#fff">
    ${icon}
    <div><div style="font-size:36px;font-weight:800;letter-spacing:-0.5px">Palinurus</div>
    <div style="margin-top:8px;font-size:16px;line-height:1.4;color:#ffb899">Your AI model reads<br>and operates your tab</div></div></div></body>`);
  await page.screenshot({ path: join(OUT, 'promo-small-440x280.png') });
});
