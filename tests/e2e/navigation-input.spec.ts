// Regression check for a bug that only showed on a real site: after a login that navigates on
// submit, the tab stopped receiving the extension's synthetic clicks and keys, so every case
// after the first one failed (settle() used to inject its DOM watcher into the document that
// was being replaced). Deterministic mock model; needs network access to saucedemo.com.
import { expect, mockSettings, openAutoOptions, test } from './fixtures';
import { startMockLLM } from './servers';

test.skip(!process.env.REAL_SITES, 'set REAL_SITES=1');
test.setTimeout(300_000);
let llm: Awaited<ReturnType<typeof startMockLLM>>;
test.beforeAll(async () => {
  llm = await startMockLLM();
});
test.afterAll(() => llm.close());

test('three logins in a row on saucedemo keep accepting clicks and keys', async ({ openPanel }) => {
  const { page } = await openPanel('https://www.saucedemo.com/', mockSettings(llm.url));
  await page.getByTestId('tab-auto').click();
  await page.getByTestId('auto-cases').fill('로그인 1 scenario:sauce\n\n로그인 2 scenario:sauce\n\n로그인 3 scenario:sauce');
  await openAutoOptions(page);
  await page.getByTestId('auto-use-url').check();
  await page.getByTestId('auto-url').fill('https://www.saucedemo.com/');
  await page.getByTestId('auto-run').click();
  await expect(page.getByTestId('auto-run')).toBeVisible({ timeout: 240_000 });
  expect(await page.getByTestId('auto-status').allInnerTexts()).toEqual(['PASS', 'PASS', 'PASS']);
});
