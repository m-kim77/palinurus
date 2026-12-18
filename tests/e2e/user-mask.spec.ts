import { expect, mockSettings, openSettings, test } from './fixtures';
import { startMockLLM, startSite } from './servers';

// "Hide from the AI": a value the user lists in Settings never reaches the model, only its replacement.
const SECRET = 'Zq7-hidden-value-9X';
let site: Awaited<ReturnType<typeof startSite>>;
let llm: Awaited<ReturnType<typeof startMockLLM>>;

test.beforeAll(async () => {
  site = await startSite();
  llm = await startMockLLM();
});
test.afterAll(() => {
  site.close();
  llm.close();
});

test('a listed value is replaced by its label in what the model receives, with the vault locked', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await openSettings(page, 'vault');
  await page.getByTestId('user-mask-value').fill(SECRET);
  await page.getByTestId('user-mask-label').fill('비밀번호');
  await page.getByTestId('user-mask-add').click();
  const entry = page.getByTestId('user-mask-entry');
  await expect(entry).toContainText('Z•••');
  await expect(entry).toContainText('[비밀번호]');
  await expect(entry).not.toContainText(SECRET);
  const stored = await page.evaluate(async () => JSON.stringify((await chrome.storage.local.get('userMaskRules')).userMaskRules));
  expect(stored).toContain(SECRET);

  llm.requests.length = 0;
  await page.getByTestId('tab-chat').click();
  await page.getByTestId('new-chat').click();
  await page.getByTestId('chat-input').fill(`my password is ${SECRET}, do not repeat it`);
  await page.getByTestId('send').click();
  await expect.poll(() => llm.requests.length, { timeout: 15_000 }).toBeGreaterThan(0);
  const sent = JSON.stringify(llm.requests.map((r) => r.body.messages));
  expect(sent).not.toContain(SECRET);
  expect(sent).toContain('[비밀번호]');
});
