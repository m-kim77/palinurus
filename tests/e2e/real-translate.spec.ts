/**
 * Translation with a real model. Opt-in:
 *   TRANSLATE=1 npx playwright test real-translate                       # Ollama, MODEL=qwen2.5vl:7b
 *   TRANSLATE=1 PROVIDER=openai BASE_URL=http://localhost:8888/v1 API_KEY=… MODEL=… npx playwright test real-translate
 * The comic page draws three speech bubbles with Japanese lines; the vision
 * model must find each one, translate it to Korean and put the box on it.
 * SHOT_DIR=<folder> saves a screenshot of the translated page.
 */
import { expect, test } from './fixtures';
import { startSite } from './servers';

test.skip(!process.env.TRANSLATE, 'set TRANSLATE=1');
test.setTimeout(600_000);

const PROVIDER = process.env.PROVIDER ?? 'ollama';
const MODEL = process.env.MODEL ?? 'qwen2.5vl:7b';
const settings = {
  providers: [
    {
      id: 'p',
      name: PROVIDER,
      kind: PROVIDER,
      baseUrl: process.env.BASE_URL ?? 'http://localhost:11434',
      apiKey: process.env.API_KEY,
      model: MODEL,
      numCtx: Number(process.env.NUM_CTX ?? 16384),
      vision: true,
    },
  ],
  activeProviderId: 'p',
  stepLimit: 20,
  autoAttachPage: true,
  translate: { target: 'ko', ...(process.env.BOX_FORMAT ? { boxFormat: process.env.BOX_FORMAT } : {}) },
};

const HANGUL = /[가-힯]/;

test(`[${MODEL}] page text and comic bubbles are translated to Korean`, async ({ openPanel }) => {
  const site = await startSite();
  const { page, target } = await openPanel(site.url + '/comic.html', settings);
  await page.getByTestId('tab-settings').click();
  await page.getByTestId('settings-nav-translate').click();

  const t0 = Date.now();
  await page.getByTestId('tr-text').click();
  await expect(target.locator('#intro bp-tr')).toHaveText(HANGUL, { timeout: 180_000 });
  await expect(target.locator('#outro bp-tr')).toHaveText(HANGUL, { timeout: 180_000 });
  const textSeconds = (Date.now() - t0) / 1000;
  const texts = await target.locator('bp-tr').allTextContents();

  const t1 = Date.now();
  await page.getByTestId('tr-images').click();
  const badge = target.locator('bp-root .badge');
  await expect(badge).toHaveText(/번역 ✓|다시 시도|글자 없음/, { timeout: 300_000 });
  const imageSeconds = (Date.now() - t1) / 1000;
  const error = (await badge.evaluate((b) => b.classList.contains('err'))) ? ((await badge.getAttribute('title')) ?? 'error') : '';
  const items = await target.locator('bp-root .it').evaluateAll((els) =>
    els.map((e) => ({ tr: e.textContent ?? '', original: e.getAttribute('title') ?? '', box: (e as HTMLElement).dataset.box!.split(',').map(Number) })),
  );
  const bubbles: { x0: number; y0: number; x1: number; y1: number; text: string }[] = await target.evaluate(() => (window as any).bubbles);
  // Each bubble should have a translated box whose centre lies inside it.
  const hits = bubbles.map((b) =>
    items.some((it) => {
      const cx = (it.box[0] + it.box[2]) / 2;
      const cy = (it.box[1] + it.box[3]) / 2;
      return cx > b.x0 && cx < b.x1 && cy > b.y0 && cy < b.y1 && HANGUL.test(it.tr);
    }),
  );
  console.log(
    JSON.stringify(
      { model: MODEL, textSeconds, texts, imageSeconds, error, items, bubblesHit: hits.filter(Boolean).length, of: bubbles.length },
      null,
      2,
    ),
  );
  if (process.env.SHOT_DIR) await target.screenshot({ path: `${process.env.SHOT_DIR}/translate-${MODEL.replace(/[^\w.-]+/g, '_')}.png`, fullPage: true });
  expect(error).toBe('');
  expect(hits.filter(Boolean).length).toBeGreaterThanOrEqual(2);
  site.close();
});

// A long real page: how soon the first translations show and how the rest follows the scroll.
test(`[${MODEL}] a long Wikipedia article translates from the top as you scroll`, async ({ openPanel }) => {
  test.skip(!process.env.TRANSLATE_SITE, 'set TRANSLATE_SITE=1 (visits ja.wikipedia.org)');
  const { page, target } = await openPanel('https://ja.wikipedia.org/wiki/%E6%BC%AB%E7%94%BB', settings);
  await page.getByTestId('tab-settings').click();
  await page.getByTestId('settings-nav-translate').click();
  const t0 = Date.now();
  await page.getByTestId('tr-text').click();
  await expect(target.locator('bp-tr').first()).toHaveText(HANGUL, { timeout: 180_000 });
  const firstSeconds = (Date.now() - t0) / 1000;
  await page.waitForTimeout(20_000);
  const after20 = await target.locator('bp-tr').count();
  const found = await page.getByTestId('tr-status').textContent();
  await target.evaluate(() => window.scrollBy(0, 4000));
  await page.waitForTimeout(20_000);
  const afterScroll = await target.locator('bp-tr').count();
  const sample = (await target.locator('#mw-content-text p bp-tr').allTextContents()).slice(0, 3);
  console.log(JSON.stringify({ model: MODEL, firstSeconds, after20, afterScroll, status: found, sample }, null, 2));
  if (process.env.SHOT_DIR) await target.screenshot({ path: `${process.env.SHOT_DIR}/wiki-${MODEL.replace(/[^\w.-]+/g, '_')}.png` });
  expect(afterScroll).toBeGreaterThan(after20);
});

// A webtoon strip: only the pieces near the screen are read, and boxes land on the right bubbles.
test(`[${MODEL}] a webtoon strip is read piece by piece while scrolling`, async ({ openPanel }) => {
  const site = await startSite();
  const { page, target } = await openPanel(site.url + '/webtoon.html', settings);
  await page.getByTestId('tab-settings').click();
  await page.getByTestId('settings-nav-translate').click();
  const t0 = Date.now();
  await page.getByTestId('tr-images').click();
  const items = target.locator('bp-root .it');
  await expect(items.first()).toHaveText(HANGUL, { timeout: 180_000 });
  const firstSeconds = (Date.now() - t0) / 1000;
  // Scroll through the episode like a reader.
  for (let y = 0; y < 5000; y += 600) {
    await target.evaluate((top) => window.scrollTo(0, top), y);
    await page.waitForTimeout(2500);
  }
  await expect(target.locator('bp-root .badge')).toHaveText(/번역 ✓|다시 시도/, { timeout: 180_000 });
  const got = await items.evaluateAll((els) => els.map((e) => ({ tr: e.textContent ?? '', box: (e as HTMLElement).dataset.box!.split(',').map(Number) })));
  const bubbles: { x0: number; y0: number; x1: number; y1: number; text: string }[] = await target.evaluate(() => (window as any).bubbles);
  const hits = bubbles.map((b) => got.some((it) => {
    const cx = (it.box[0] + it.box[2]) / 2;
    const cy = (it.box[1] + it.box[3]) / 2;
    return cx > b.x0 && cx < b.x1 && cy > b.y0 && cy < b.y1 && HANGUL.test(it.tr);
  }));
  console.log(JSON.stringify({ model: MODEL, firstSeconds, items: got, hits }, null, 2));
  if (process.env.SHOT_DIR) {
    await target.evaluate(() => window.scrollTo(0, 1250));
    await page.waitForTimeout(300);
    await target.screenshot({ path: `${process.env.SHOT_DIR}/webtoon-${MODEL.replace(/[^\w.-]+/g, '_')}.png` });
  }
  expect(hits.filter(Boolean).length).toBeGreaterThanOrEqual(3);
  site.close();
});
