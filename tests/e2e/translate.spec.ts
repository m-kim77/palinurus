import type { Page } from '@playwright/test';
import { expect, mockSettings, test } from './fixtures';
import { makePng, startMockLLM, startSite } from './servers';

let site: Awaited<ReturnType<typeof startSite>>;
let other: Awaited<ReturnType<typeof startSite>>;
let llm: Awaited<ReturnType<typeof startMockLLM>>;

test.beforeAll(async () => {
  site = await startSite();
  other = await startSite(); // a second origin, for cross-origin images
  llm = await startMockLLM();
});
test.afterAll(() => {
  site.close();
  other.close();
  llm.close();
});
test.beforeEach(() => {
  llm.requests.length = 0;
  site.log.length = 0;
  other.log.length = 0;
});

const isText = (r: any) => String(r.body.messages[0]?.content).includes('You are a professional translator');
const isImage = (r: any) => String(r.body.messages[0]?.content).includes('You read the text in images');
const sentTexts = () => llm.requests.filter(isText).flatMap((r) => JSON.parse(String(r.body.messages[1].content).replace(/^[^[]*/, '')) as string[]);

/** Starts the content script in the target tab and sends it a command, as the right-click menu does. */
async function command(panel: Page, tabId: number, msg: object) {
  await panel.evaluate(
    async ({ tabId, msg }) => {
      await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['translate.js'] });
      await chrome.tabs.sendMessage(tabId, { type: 'bp-tr', ...msg });
    },
    { tabId, msg },
  );
}

test('page text: translations appear under each paragraph, nearest first, and go away again', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/translate.html', { ...mockSettings(llm.url), translate: { engine: 'llm' } });
  const before = await target.locator('body').innerHTML();
  await page.getByTestId('tab-settings').click();
  await page.getByTestId('settings-nav-translate').click();
  await page.getByTestId('tr-text').click();

  await expect(target.locator('#p1 bp-tr')).toHaveText('[KO] This is the first paragraph.');
  await expect(target.locator('#title bp-tr')).toHaveText('[KO] Hello world');
  // Links stay inside the paragraph; the translation follows the whole sentence.
  await expect(target.locator('#p2 bp-tr')).toHaveText('[KO] Click here to continue.');
  await expect(target.locator('#li1 bp-tr')).toHaveClass('bp-i'); // short items stay on one line
  // Already Korean, code, numbers and translate=no text are left alone.
  for (const id of ['ko', 'code', 'num', 'skip']) await expect(target.locator(`#${id} bp-tr`)).toHaveCount(0);
  expect(sentTexts().some((s) => s.includes('이미 한국어'))).toBe(false);

  // The paragraph far below waits until it comes near the screen.
  await page.waitForTimeout(800);
  expect(sentTexts()).not.toContain('Far away paragraph at the bottom.');
  await expect(target.locator('#far bp-tr')).toHaveCount(0);
  await target.locator('#far').scrollIntoViewIfNeeded();
  await expect(target.locator('#far bp-tr')).toHaveText('[KO] Far away paragraph at the bottom.');

  // Text added later (infinite scroll, SPA) is picked up.
  await target.evaluate(() => {
    const p = document.createElement('p');
    p.id = 'new';
    p.textContent = 'Added later.';
    document.getElementById('dyn')!.append(p);
  });
  await expect(target.locator('#new bp-tr')).toHaveText('[KO] Added later.');
  // A paragraph the page rewrites is translated again (once it is back on screen).
  await target.evaluate(() => window.scrollTo(0, 0));
  await target.evaluate(() => (document.getElementById('p1')!.firstChild!.nodeValue = 'Rewritten by the page.'));
  await expect(target.locator('#p1 bp-tr')).toHaveText('[KO] Rewritten by the page.');

  await expect(page.getByTestId('tr-status')).toContainText('문단');
  // Batches carry the page title as context and ask for Korean without thinking.
  const req = llm.requests.find(isText)!;
  expect(String(req.body.messages[0].content)).toContain('Korean');
  expect(String(req.body.messages[1].content)).toContain('Translate Test');
  expect(req.body.chat_template_kwargs).toEqual({ enable_thinking: false });

  await page.getByTestId('tr-off').click();
  await expect(target.locator('bp-tr')).toHaveCount(0);
  await target.evaluate(() => {
    document.getElementById('new')!.remove();
    document.getElementById('p1')!.firstChild!.nodeValue = 'This is the first paragraph.';
  });
  expect(await target.locator('body').innerHTML()).toBe(before);
});

test('page text: translation-only mode keeps links and restores the original', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/translate.html', { ...mockSettings(llm.url), translate: { mode: 'replace', engine: 'llm' } });
  await page.getByTestId('tab-settings').click();
  await page.getByTestId('settings-nav-translate').click();
  await page.getByTestId('tr-text').click();
  await expect(target.locator('#p1')).toHaveText('[KO] This is the first paragraph.');
  // Each piece went back where it came from: the link keeps its own words.
  await expect(target.locator('#p2')).toHaveText('KO(Click) KO(here) KO(to continue.)');
  await expect(target.locator('#link')).toHaveText('KO(here)');
  await expect(target.locator('bp-tr')).toHaveCount(0);

  await page.getByTestId('tr-text').click(); // off
  await expect(target.locator('#p1')).toHaveText('This is the first paragraph.');
  await expect(target.locator('#p2')).toHaveText('Click here to continue.');
  await expect(target.locator('#link')).toHaveText('here');
});

test('page text: stays on for the next page of the same site, and sites can be always on', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/translate.html', { ...mockSettings(llm.url), translate: { engine: 'llm' } });
  await page.getByTestId('tab-settings').click();
  await page.getByTestId('settings-nav-translate').click();
  await page.getByTestId('tr-text').click();
  await expect(target.locator('#p1 bp-tr')).toBeVisible();
  await target.locator('#next').click();
  await target.waitForURL(/page=2/);
  await expect(target.locator('#p1 bp-tr')).toHaveText('[KO] This is the first paragraph.');

  // Off, then "always on this site": a fresh load translates by itself.
  await page.getByTestId('tr-text').click();
  await expect(target.locator('bp-tr')).toHaveCount(0);
  await page.getByTestId('tr-site-text').check();
  await target.goto(site.url + '/translate.html?page=3');
  await expect(target.locator('#p1 bp-tr')).toHaveText('[KO] This is the first paragraph.');
});

test('page text: a dead model shows the error and the retry button', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/translate.html', { ...mockSettings('http://127.0.0.1:9/v1'), translate: { engine: 'llm' } });
  await page.getByTestId('tab-settings').click();
  await page.getByTestId('settings-nav-translate').click();
  await page.getByTestId('tr-text').click();
  await expect(page.getByTestId('tr-error')).toContainText(/연결 실패|Connection failed/, { timeout: 20_000 });
  await expect(page.getByTestId('tr-error').getByRole('button')).toBeVisible();
});

test('images: same- and cross-origin pictures get translated boxes drawn over them', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/images.html', mockSettings(llm.url, { vision: true }));
  // A cross-origin image without CORS: the page can't read its pixels, the service worker downloads it.
  await target.evaluate((src) => {
    const img = document.createElement('img');
    img.id = 'cross';
    img.src = src;
    img.width = 500;
    img.height = 320;
    document.getElementById('slot')!.append(img);
    return new Promise((r) => (img.onload = r));
  }, other.url + '/img/500x320.png');

  await page.getByTestId('tab-settings').click();
  await page.getByTestId('settings-nav-translate').click();
  await page.getByTestId('tr-images').click();
  const items = target.locator('bp-root .it');
  await expect(items).toHaveCount(2);
  await expect(items.filter({ hasText: '[KO] 안녕 400x300' })).toHaveCount(1);
  await expect(items.filter({ hasText: '[KO] 안녕 500x320' })).toHaveCount(1);
  // The tiny icon is skipped.
  expect(llm.requests.filter(isImage)).toHaveLength(2);

  // Drawn where the model said: box 200..800 × 420..580 of 1000.
  const pic = (await target.locator('#pic').boundingBox())!;
  const box = (await items.filter({ hasText: '400x300' }).boundingBox())!;
  expect(Math.abs(box.x + box.width / 2 - (pic.x + pic.width / 2))).toBeLessThan(6);
  expect(Math.abs(box.y + box.height / 2 - (pic.y + pic.height / 2))).toBeLessThan(6);
  expect(box.width).toBeGreaterThan(pic.width * 0.55);
  // Colour picked from around the box (white page), dark text on it.
  await expect(items.first()).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await expect(items.first()).toHaveCSS('color', 'rgb(17, 17, 17)');
  // The cross-origin image came through the service worker with the page as Referer.
  const fetched = other.log.filter((l) => l.path === '/img/500x320.png');
  expect(fetched.some((l) => l.headers.referer === target.url())).toBe(true);

  // The badge switches between original and translation; boxes follow the image when it moves.
  const badge = target.locator('bp-root .badge').first();
  await expect(badge).toHaveText('번역 ✓');
  await badge.click();
  await expect(items.first()).toBeHidden();
  await badge.click();
  await expect(items.first()).toBeVisible();
  await target.evaluate(() => (document.body.style.marginLeft = '120px'));
  await expect
    .poll(async () => {
      const p = (await target.locator('#pic').boundingBox())!;
      const b = (await items.filter({ hasText: '400x300' }).boundingBox())!;
      return Math.round(b.x + b.width / 2 - (p.x + p.width / 2));
    })
    .toBe(0);

  // Cached: turning it off and on again asks the model nothing new.
  await page.getByTestId('tr-images').click();
  await expect(items).toHaveCount(0);
  const asked = llm.requests.filter(isImage).length;
  await page.getByTestId('tr-images').click();
  await expect(items).toHaveCount(2);
  expect(llm.requests.filter(isImage).length).toBe(asked);
});

test('images: a replacement at the same URL and size is read after a reload', async ({ openPanel }) => {
  const { page, target, tabId } = await openPanel(site.url + '/images.html', mockSettings(llm.url, { vision: true }));
  const path = '/img/450x320.png';
  const src = other.url + path;
  const loadImage = async () => {
    await target.evaluate(async (url) => {
      const img = document.createElement('img');
      img.src = url;
      document.getElementById('slot')!.append(img);
      await img.decode();
    }, src);
    await command(page, tabId, { cmd: 'image', srcUrl: src });
    await expect(target.locator('bp-root .it')).toHaveText('[KO] 안녕 450x320');
  };
  try {
    await loadImage();
    expect(llm.requests.filter(isImage)).toHaveLength(1);
    other.images.set(path, makePng(450, 320, 125));
    await target.reload();
    await loadImage();
    expect(llm.requests.filter(isImage)).toHaveLength(2);
  } finally {
    other.images.delete(path);
  }
});

test('images: a long webtoon is read piece by piece as it scrolls into view', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/tall.html', mockSettings(llm.url, { vision: true }));
  await page.getByTestId('tab-settings').click();
  await page.getByTestId('settings-nav-translate').click();
  await page.getByTestId('tr-images').click();
  const items = target.locator('bp-root .it');
  await expect(items.first()).toBeVisible();
  await page.waitForTimeout(1500);
  const first = llm.requests.filter(isImage).length;
  // 6000px tall at 300px wide: ~17 pieces, but only the few near the screen are sent.
  expect(first).toBeGreaterThan(0);
  expect(first).toBeLessThan(6);
  // Each piece is a normal-shaped panel, not the whole strip squeezed.
  const sizes = llm.requests.filter(isImage).map((r) => /Image size: (\d+)x(\d+)/.exec(String(r.body.messages[1].content[0].text))!.slice(1).map(Number));
  expect(sizes.every(([w, h]) => h / w > 1.2 && h / w < 1.6)).toBe(true);

  await target.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await expect.poll(() => llm.requests.filter(isImage).length, { timeout: 20_000 }).toBeGreaterThan(first);
  // The last piece's box sits near the bottom of the strip.
  const strip = (await target.locator('#strip').boundingBox())!;
  await expect
    .poll(async () => {
      const boxes = await items.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().bottom));
      return Math.max(...boxes);
    }, { timeout: 20_000 })
    .toBeGreaterThan(strip.y + strip.height - 400);
});

test('right-click: one image, and a selection popup', async ({ openPanel }) => {
  const { page, target, tabId } = await openPanel(site.url + '/images.html', mockSettings(llm.url, { vision: true }));
  await command(page, tabId, { cmd: 'image', srcUrl: site.url + '/img/400x300.png' });
  await expect(target.locator('bp-root .it')).toHaveText('[KO] 안녕 400x300');

  await target.locator('h1').selectText();
  await command(page, tabId, { cmd: 'selection', text: 'Comic page' });
  await expect(target.locator('bp-pop .body')).toHaveText('[KO] Comic page');
  await target.keyboard.press('Escape');
  await expect(target.locator('bp-pop')).toHaveCount(0);
});
