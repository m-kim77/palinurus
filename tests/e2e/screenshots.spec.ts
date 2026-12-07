/** Opt-in UI screenshots (also usable for the Chrome Web Store): SCREENSHOTS=1 npx playwright test screenshots */
import { mkdirSync } from 'node:fs';
import { ask, expect, mockSettings, test } from './fixtures';
import { startMockLLM, startSite, startWebSite } from './servers';

test.skip(!process.env.SCREENSHOTS, 'set SCREENSHOTS=1');
const OUT = process.env.SCREENSHOTS_DIR ?? 'screenshots';

test('capture panel screens', async ({ openPanel }) => {
  mkdirSync(OUT, { recursive: true });
  const site = await startSite();
  const llm = await startMockLLM();
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url, { name: 'Ollama', model: 'qwen3:8b' }));
  await page.screenshot({ path: `${OUT}/0-empty.png` });
  await ask(page, '로그인 해줘 scenario:login');
  await page.getByTestId('msg-tool').first().click();
  await page.screenshot({ path: `${OUT}/1-chat.png` });
  await page.getByTestId('tab-network').click();
  await page.getByTestId('net-row').filter({ hasText: '/api/login' }).click();
  await expect(page.getByTestId('net-request')).toBeVisible();
  await page.screenshot({ path: `${OUT}/2-network.png` });
  await page.getByTestId('tab-settings').click();
  await page.getByTestId('detect').click();
  await page.waitForTimeout(3000);
  await page.screenshot({ path: `${OUT}/3-settings.png` });
  await page.getByTestId('add-preset').selectOption('unsloth');
  await page.screenshot({ path: `${OUT}/4-provider-form.png` });
  site.close();
  llm.close();
});

test('capture translation screens', async ({ openPanel }) => {
  mkdirSync(OUT, { recursive: true });
  const site = await startSite();
  const llm = await startMockLLM();
  const { page, target } = await openPanel(site.url + '/comic.html', mockSettings(llm.url, { name: 'Unsloth', model: 'Qwen3-VL', vision: true }));
  await page.getByTestId('tab-settings').click();
  await page.getByTestId('settings-nav-translate').click();
  await page.getByTestId('tr-text').click();
  await page.getByTestId('tr-images').click();
  await expect(target.locator('bp-root .it').first()).toBeVisible();
  await expect(target.locator('#intro bp-tr')).toBeVisible();
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${OUT}/5-translate-panel.png` });
  await target.screenshot({ path: `${OUT}/6-translate-page.png` });
  site.close();
  llm.close();
});

test('capture web search screens', async ({ openPanel }) => {
  mkdirSync(OUT, { recursive: true });
  const site = await startSite();
  const web = await startWebSite();
  const llm = await startMockLLM();
  const { page } = await openPanel(site.url + '/', { ...mockSettings(llm.url, { name: 'LM Studio', model: 'gemma-4-12b' }), web: { engine: 'searxng', searxngUrl: web.url } });
  await ask(page, '브라우저 파일럿 2.0 소식 찾아줘 scenario:web');
  await page.screenshot({ path: `${OUT}/7-web-search.png` });
  await page.getByTestId('tab-settings').click();
  await page.getByTestId('web-settings').scrollIntoViewIfNeeded();
  await page.getByTestId('web-settings').screenshot({ path: `${OUT}/8-web-settings.png` });
  site.close();
  web.close();
  llm.close();
});
