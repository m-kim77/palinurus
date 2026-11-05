/** Opt-in UI screenshots (also usable for the Chrome Web Store): SCREENSHOTS=1 npx playwright test screenshots */
import { mkdirSync } from 'node:fs';
import { ask, expect, mockSettings, test } from './fixtures';
import { startMockLLM, startSite } from './servers';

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
