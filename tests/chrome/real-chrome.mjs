/**
 * Opt-in check in the installed Google Chrome (not Playwright's Chromium).
 * The built extension is installed into a throwaway profile and driven through
 * the real side panel. A Chrome window is shown for a minute or two: side
 * panels and genuinely hidden background tabs only exist in a visible browser,
 * so run it when you are not using the computer.
 *
 *   npm run test:chrome              # side panel, picked tab working in the background, cleanup
 *   LLM=1 npm run test:chrome        # + real sites (httpbin form, Naver) with Ollama qwen3:8b
 *
 * Env: CHROME_PATH, PROVIDER (ollama|openai|anthropic), BASE_URL, MODEL, API_KEY,
 *      SHOTS_DIR (save side panel screenshots).
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';
import { startMockLLM, startSite } from '../e2e/servers.ts';

const EXT = process.env.EXT_DIR ?? join(import.meta.dirname, '../../dist');
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SHOTS = process.env.SHOTS_DIR;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? '  ✓' : '  ✘'} ${name}${detail ? `  — ${String(detail).replace(/\s+/g, ' ').slice(0, 220)}` : ''}`);
};

const site = await startSite();
const llm = await startMockLLM();
const settings = {
  providers: [
    { id: 'mock', name: 'Mock', kind: 'openai', baseUrl: llm.url, model: 'mock-model' },
    { id: 'mock-vision', name: 'Mock vision', kind: 'openai', baseUrl: llm.url, model: 'mock-vision-vl', vision: true },
    {
      id: 'real',
      name: process.env.PROVIDER ?? 'ollama',
      kind: process.env.PROVIDER ?? 'ollama',
      baseUrl: process.env.BASE_URL ?? 'http://localhost:11434',
      apiKey: process.env.API_KEY,
      model: process.env.MODEL ?? 'qwen3:8b',
      numCtx: 16384,
      think: true,
    },
  ],
  activeProviderId: 'mock',
  language: 'ko',
  stepLimit: 15,
  autoAttachPage: true,
  confirmRisky: false, // unattended: nobody is there to press Allow
};

const profile = mkdtempSync(join(tmpdir(), 'palinurus-chrome-'));
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: false,
  pipe: true,
  enableExtensions: true,
  // Don't attach to the extension's worker: a DevTools session keeps it alive,
  // and we want Chrome to stop and restart it like it does for real users.
  targetFilter: (t) => t.type() !== 'service_worker',
  // Keep Chrome's normal background-tab behaviour (timer throttling etc.).
  ignoreDefaultArgs: ['--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'],
  userDataDir: profile,
  defaultViewport: null,
  args: ['--window-size=1400,900', '--no-first-run', '--no-default-browser-check'],
});

try {
  console.log(await browser.version());
  const extId = await browser.installExtension(EXT);
  const base = `chrome-extension://${extId}/`;
  const panelUrl = `${base}sidepanel.html`;

  const [shop] = await browser.pages();
  await shop.goto(`${site.url}/`);
  const helper = await browser.newPage();
  await helper.goto(`${panelUrl}?helper=1`);
  await helper.evaluate((s) => chrome.storage.local.set({ settings: s }), settings);
  const rules = await helper.evaluate(() => chrome.declarativeNetRequest.getDynamicRules());
  check('background worker ran (Origin header rule installed)', rules.some((r) => r.id === 1));
  const windowId = await helper.evaluate(async () => (await chrome.windows.getCurrent()).id);

  // sidePanel.open() needs a user gesture, so click a button on an extension page.
  await helper.evaluate((wid) => {
    const b = document.createElement('button');
    b.id = 'open-panel';
    b.style.cssText = 'position:fixed;inset:0;z-index:99999';
    b.onclick = () => chrome.sidePanel.open({ windowId: wid });
    document.body.append(b);
  }, windowId);
  await helper.click('#open-panel');
  const panel = await (await browser.waitForTarget((t) => t.url() === panelUrl, { timeout: 10_000 })).asPage();
  check('side panel opens in the window', true);
  await helper.close();
  await shop.bringToFront();
  await panel.waitForSelector('[data-testid=target]');

  // The pinned-tab chips are flex items, so innerText puts line breaks between them.
  const label = async () => (await panel.$eval('[data-testid=target]', (e) => e.innerText)).replace(/\s+/g, ' ').trim();
  const waitLabel = async (re) => {
    for (let i = 0; i < 25 && !re.test(await label()); i++) await sleep(200);
    return label();
  };
  const tabIdOf = (prefix) =>
    panel.evaluate(async (p) => {
      const tabs = await chrome.tabs.query({});
      return (tabs.find((t) => t.url === p) ?? tabs.find((t) => t.url?.startsWith(p)))?.id;
    }, prefix);
  const pick = async (tabId) => {
    for (let i = 0; i < 20; i++) {
      const picked = await panel.select('[data-testid=target-select]', String(tabId));
      if (picked[0] === String(tabId)) return;
      await sleep(200); // the tab list may still be loading
    }
    throw new Error(`could not pick tab ${tabId}`);
  };
  const activeTabId = () => panel.evaluate(async (w) => (await chrome.tabs.query({ active: true, windowId: w }))[0]?.id, windowId);
  const activate = (id) => panel.evaluate((tabId) => chrome.tabs.update(tabId, { active: true }), id);
  const useProvider = async (id) => {
    await panel.evaluate((pid) => chrome.storage.local.get('settings').then(({ settings: s }) => chrome.storage.local.set({ settings: { ...s, activeProviderId: pid } })), id);
    await sleep(300);
  };
  // Poll from here instead of waitForSelector: works even while the panel is hidden.
  const waitDone = async (timeoutMs) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (await panel.$('[data-testid=send]')) return true;
      await sleep(250);
    }
    return false;
  };

  const other = await browser.newPage();
  await other.goto(`${site.url}/page2.html`);
  const shopId = await tabIdOf(`${site.url}/`);
  const otherId = await tabIdOf(`${site.url}/page2.html`);

  // 1) Following the tab the user is looking at.
  await activate(otherId);
  let t = await waitLabel(/Search/);
  check('panel follows the tab the user switches to', /Search/.test(t), t);
  await activate(shopId);
  t = await waitLabel(/Test Shop/);
  check('panel follows switching back', /Test Shop/.test(t), t);
  const size = await panel.evaluate(() => [innerWidth, document.documentElement.scrollWidth]);
  check('panel layout fits the side panel width', size[1] <= size[0], `${size[0]}px wide, content ${size[1]}px`);

  // 2) Pick the shop tab, then the user moves to another tab. The AI keeps
  //    working on the (now hidden) shop tab and never switches the user's view.
  await pick(shopId);
  t = await waitLabel(/📌.*Test Shop/);
  check('picking a tab locks the AI to it', /📌.*Test Shop/.test(t), t);
  await activate(otherId);
  await sleep(500);
  t = await label();
  check('picked tab stays the target when the user switches tabs', /Test Shop/.test(t), t);
  check('picked tab is really hidden in the background', (await shop.evaluate(() => document.visibilityState)) === 'hidden');
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });

  async function startAsk(prompt) {
    await panel.click('[data-testid=chat-input]');
    await panel.keyboard.sendCharacter(prompt); // like typing/paste: React sees the input event
    await panel.waitForSelector('[data-testid=send]:not([disabled])', { timeout: 3_000 });
    await panel.click('[data-testid=send]');
    await panel.waitForSelector('[data-testid=stop]', { timeout: 5_000 }).catch(() => {});
  }
  async function finishAsk(name, t0, timeoutMs = 300_000) {
    const done = await waitDone(timeoutMs);
    const tools = await panel.$$eval('[data-testid=msg-tool]', (els) => els.map((e) => e.innerText.replace(/\s+/g, ' ').trim()));
    const answer = await panel.$$eval('[data-testid=msg-assistant]', (els) => els.at(-1)?.innerText ?? '');
    const secs = (Date.now() - t0) / 1000;
    console.log(`    · ${name}: ${secs.toFixed(1)}s${done ? '' : ' (TIMED OUT)'}, ${tools.length} actions — ${tools.join(' | ').slice(0, 150)}`);
    return { answer: answer.trim(), secs, done };
  }
  const newChat = async (name) => {
    if (SHOTS) await panel.screenshot({ path: join(SHOTS, `${name.replace(/\W+/g, '_')}.png`) }).catch(() => {});
    await panel.click('[data-testid=new-chat]');
  };
  const ask = async (name, prompt) => {
    const t0 = Date.now();
    await startAsk(prompt);
    const res = await finishAsk(name, t0);
    if (res.done) await newChat(name);
    return res;
  };

  let r = await ask('login (background tab)', 'scenario:login');
  const bgSecs = r.secs;
  check('background tab: form filled and submitted', r.answer === '로그인 완료: 성공' && (await shop.$eval('#result', (e) => e.textContent)) === 'Welcome test@example.com', r.answer);
  await shop.goto(`${site.url}/spa.html`);
  r = await ask('spa (background tab)', 'scenario:spa');
  check('background tab: time field + late-rendered results', r.answer === 'spa ok', r.answer);
  await shop.goto(`${site.url}/`);
  const tabsBefore = (await browser.pages()).length;
  r = await ask('new-tab link (background tab)', 'scenario:newtab');
  const opened = (await browser.pages()).filter((p) => p !== shop && p.url() === `${site.url}/page2.html`);
  check('background tab: target=_blank link opens a new tab the AI can switch to', r.answer === 'newtab ok' && (await browser.pages()).length === tabsBefore + 1 && opened.length === 1, `${r.answer}, ${shop.url()}`);
  for (const p of opened) await p.close();
  await shop.goto(`${site.url}/`);
  await useProvider('mock-vision');
  llm.requests.length = 0;
  r = await ask('screenshots (background tab)', 'scenario:login');
  const imgs = llm.requests.flatMap((q) => q.body.messages).filter((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url')).length;
  check('background tab: screenshots work for vision models', r.answer === '로그인 완료: 성공' && imgs > 0, `${r.answer}, ${imgs} messages with images`);
  await useProvider('mock');
  check("the user's tab was never switched", (await activeTabId()) === otherId);

  // 3) Chrome minimized (or covered by another app): the side panel is hidden too.
  await shop.goto(`${site.url}/`);
  const t0 = Date.now();
  await startAsk('scenario:login');
  await panel.evaluate((w) => chrome.windows.update(w, { state: 'minimized' }), windowId);
  await sleep(400);
  const vis = await panel.evaluate(() => document.visibilityState);
  r = await finishAsk('login (window minimized)', t0, 170_000);
  // Restore before touching the panel again (clicks need a visible page).
  await panel.evaluate((w) => chrome.windows.update(w, { state: 'normal' }), windowId);
  await sleep(500);
  if (r.done) await newChat('login (window minimized)');
  check(
    'minimized window: the run still completes',
    r.answer === '로그인 완료: 성공' && (await shop.$eval('#result', (e) => e.textContent)) === 'Welcome test@example.com',
    `panel was ${vis}; ${r.secs.toFixed(1)}s vs ${bgSecs.toFixed(1)}s with the window visible`,
  );

  // 3b) (LONG=1) After five minutes hidden, Chrome throttles pages much harder
  //     (timers fire about once a minute). The agent must keep its pace.
  if (process.env.LONG) {
    await shop.goto(`${site.url}/`);
    await panel.evaluate((w) => chrome.windows.update(w, { state: 'minimized' }), windowId);
    console.log('    (window minimized; waiting 5.5 minutes…)');
    await sleep(330_000);
    const t1 = Date.now();
    // The panel is hidden, so start the run from inside the page.
    await panel.evaluate(() => {
      const box = document.querySelector('[data-testid=chat-input]');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(box, 'scenario:login');
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await sleep(300);
    await panel.evaluate(() => document.querySelector('[data-testid=send]').click());
    r = await finishAsk('login (minimized 5+ min)', t1, 280_000);
    await panel.evaluate((w) => chrome.windows.update(w, { state: 'normal' }), windowId);
    await sleep(500);
    if (r.done) await newChat('login (minimized 5+ min)');
    check(
      'minimized for 5+ minutes: the run still completes at normal speed',
      r.answer === '로그인 완료: 성공' && r.secs < 30,
      `${r.secs.toFixed(1)}s vs ${bgSecs.toFixed(1)}s with the window visible`,
    );
  }

  // 4) Real sites with a real model, also in a background tab (optional).
  if (process.env.LLM) {
    await useProvider('real');
    const form = await browser.newPage();
    await form.goto('https://httpbin.org/forms/post');
    await pick(await tabIdOf('https://httpbin.org/forms/post'));
    await activate(otherId);
    await ask(
      'httpbin (background tab)',
      '이 피자 주문 폼을 채워줘. 이름: 홍길동, 전화: 010-1234-5678, 이메일: hong@example.com, 사이즈: Medium, 토핑: Bacon과 Extra Cheese, 요청사항: 문 앞에 두세요. 다 채우면 Submit order 버튼을 눌러줘.',
    );
    const f = await form.$eval('body', (e) => JSON.parse(e.innerText).form).catch(() => ({}));
    check(
      'httpbin: the server received the filled form',
      f.custname === '홍길동' && f.custtel === '010-1234-5678' && f.custemail === 'hong@example.com' && f.size === 'medium' &&
        String(f.comments).includes('문 앞에 두세요') && JSON.stringify([f.topping].flat().sort()) === '["bacon","cheese"]',
      JSON.stringify(f),
    );
    const naver = await browser.newPage();
    await naver.goto('https://www.naver.com');
    await pick(await tabIdOf('https://www.naver.com'));
    await activate(otherId);
    r = await ask('naver (background tab)', '네이버 검색창에 "서울 날씨"를 입력하고 검색해줘. 검색 결과에 나온 현재 기온을 알려줘.');
    const query = (() => {
      try {
        return new URL(naver.url()).searchParams.get('query');
      } catch {
        return null;
      }
    })();
    check('naver: searched "서울 날씨"', query === '서울 날씨', naver.url());
    check('naver: answered with a temperature', /\d+(\.\d+)?\s*°|도/.test(r.answer), r.answer);
    check("the user's tab was never switched (real sites)", (await activeTabId()) === otherId);
    await useProvider('mock');
    await pick(shopId);
  }

  // 5) Debugger cleanup: attach (network recording), let Chrome stop the worker,
  //    then close the panel. Chrome's "debugging this browser" banner must go away.
  await panel.click('[data-testid=tab-network]');
  await panel.waitForSelector('[data-testid=net-start]:not([disabled]), [data-testid=net-toggle]');
  if (await panel.$('[data-testid=net-start]')) await panel.click('[data-testid=net-start]');
  await panel.waitForSelector('[data-testid=net-toggle]');
  const cdp = await panel.createCDPSession();
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.stopAllWorkers');
  await sleep(1500); // the panel reconnects to the restarted worker
  await panel.evaluate(() => window.close()).catch(() => {});
  await sleep(1500);
  check('the panel closes', !browser.targets().some((x) => x.url() === panelUrl));
  const probe = await browser.newPage();
  await probe.goto(`${panelUrl}?probe=1`);
  const state = await probe.evaluate(async (id) => {
    try {
      await chrome.debugger.attach({ tabId: id }, '1.3');
      await chrome.debugger.detach({ tabId: id });
      return 'detached';
    } catch (e) {
      return e.message;
    }
  }, shopId);
  check('closing the panel detaches the debugger, even after a worker restart', state === 'detached', state);
} catch (e) {
  check('run', false, e.stack);
} finally {
  await browser.close();
  site.close();
  llm.close();
  rmSync(profile, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
