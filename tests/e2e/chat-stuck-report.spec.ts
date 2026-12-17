import { expect, mockSettings, test } from './fixtures';
import { startMockLLM, startSite } from './servers';

// The stuck report of a direct chat run (delegate-task §4.8): a run that ends on a failed call is
// asked about once, with no tools, and a report button appears under its answer. The extension
// sends nothing: the button opens a prefilled GitHub link the user follows themselves.

let site: Awaited<ReturnType<typeof startSite>>;
let llm: Awaited<ReturnType<typeof startMockLLM>>;
test.beforeAll(async () => {
  site = await startSite();
  llm = await startMockLLM();
});
test.afterAll(async () => {
  await site.close();
  await llm.close();
});

test('a chat run that ends after a failed call is asked once and offers a report the user reads first', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  const before = llm.requests.length;
  await page.getByTestId('chat-input').fill('scenario:bad-ref');
  await page.getByTestId('send').click();

  // The diagnosis question is the one extra model call, and it has no tools.
  const button = page.getByTestId('delegate-report-button');
  await expect(button).toHaveAttribute('data-state', 'ready', { timeout: 30_000 });
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('recovered');
  const asked = llm.requests.slice(before).filter((r) => JSON.stringify(r.body.messages).includes('Only say what got in the way'));
  expect(asked).toHaveLength(1);
  expect(asked[0].body.tools ?? []).toEqual([]);

  // The question's cost is part of the run's own usage record (source chat): 2 model calls of the run and the 1 question.
  await expect
    .poll(async () => (await page.evaluate(async () => (await chrome.storage.local.get('usage')).usage as { source: string; llmCalls: number; reason: string }[])).map((r) => `${r.source}:${r.llmCalls}`))
    .toEqual(['chat:3']);

  await button.click();
  const preview = await page.getByTestId('delegate-report-text').inputValue();
  expect(preview).toContain('Palinurus stuck report. Nothing was sent');
  expect(preview).not.toContain('scenario:bad-ref');
  expect(preview).not.toContain(site.url);
  expect(preview).not.toContain('recovered');
  const href = await page.getByTestId('delegate-report-open').getAttribute('href');
  expect(href).toMatch(/^https:\/\/github\.com\/m-kim77\/palinurus\/issues\/new\?template=stuck-report\.yml/);

  // A new chat clears it, and a run with no failed call is not asked about.
  await page.getByTestId('new-chat').click();
  await expect(page.getByTestId('delegate-report-button')).toHaveCount(0);
  await page.getByTestId('chat-input').fill('hello');
  await page.getByTestId('send').click();
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('OK');
  await page.waitForTimeout(300);
  await expect(page.getByTestId('delegate-report-button')).toHaveCount(0);
});

test('with diagnoseStuck off no question is asked and no button shows', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', { ...mockSettings(llm.url), diagnoseStuck: false });
  const before = llm.requests.length;
  await page.getByTestId('chat-input').fill('scenario:bad-ref');
  await page.getByTestId('send').click();
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('recovered');
  await page.waitForTimeout(500);
  await expect(page.getByTestId('delegate-report-button')).toHaveCount(0);
  expect(llm.requests.slice(before).filter((r) => JSON.stringify(r.body.messages).includes('Only say what got in the way'))).toHaveLength(0);
});
