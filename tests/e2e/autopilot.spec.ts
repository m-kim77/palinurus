import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { expect, mockSettings, seedAptitude, test } from './fixtures';
import { startMockLLM, startSite } from './servers';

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

const item = (n: number, query = '') => `${site.url}/ap/item/${n}${query}`;

async function openAutopilot(panel: Page) {
  await panel.getByTestId('tab-auto').click();
  await panel.getByTestId('auto-mode-autopilot').click();
}

/** Fills the plan screen and gets the draft; the run is not started. */
async function draft(panel: Page, items: string[], options: { attempts?: number; failStreak?: number; ask?: boolean } = {}) {
  await panel.getByTestId('ap-goal').fill('이 상품 페이지에서 가격을 읽어 와');
  await panel.getByTestId('ap-items').fill(items.join('\n'));
  await panel.getByTestId('ap-columns').fill('price');
  if (options.attempts || options.failStreak || options.ask) {
    await panel.getByTestId('ap-options').locator('summary').click();
    if (options.attempts) await panel.getByTestId('ap-limit-attempts').fill(String(options.attempts));
    if (options.failStreak) await panel.getByTestId('ap-limit-failStreak').fill(String(options.failStreak));
    if (options.ask) await panel.getByTestId('ap-risky-ask').check();
  }
  await panel.getByTestId('ap-draft').click();
  await expect(panel.getByTestId('ap-plan')).toBeVisible({ timeout: 20_000 });
}

test('autopilot cannot be started with a model that has not passed the aptitude test', async ({ openPanel }) => {
  const { page: panel } = await openPanel(`${site.url}/index.html`, mockSettings(llm.url));
  await openAutopilot(panel);
  await expect(panel.getByTestId('ap-block')).toContainText('적성 테스트');
  await panel.getByTestId('ap-goal').fill('가격 읽기');
  await panel.getByTestId('ap-items').fill(item(1));
  await expect(panel.getByTestId('ap-draft')).toBeDisabled();
  await expect(panel.getByTestId('ap-list-from-page')).toBeDisabled();

  await seedAptitude(panel, llm.url, 'chat');
  await panel.getByTestId('tab-chat').click();
  await openAutopilot(panel);
  await expect(panel.getByTestId('ap-block')).toContainText('채팅만 권장');
  await expect(panel.getByTestId('ap-draft')).toBeDisabled();

  await panel.getByTestId('ap-open-models').click();
  await expect(panel.getByTestId('aptitude-open')).toBeVisible();
});

test('a run works through the list, writes the ledger itself and stops before a risky button', async ({ openPanel }) => {
  test.setTimeout(120_000);
  const { page: panel } = await openPanel(`${site.url}/index.html`, mockSettings(llm.url));
  await seedAptitude(panel, llm.url);
  await openAutopilot(panel);
  await expect(panel.getByTestId('ap-block')).toHaveCount(0);
  await draft(panel, [item(1), item(2), item(3), item(4), item(5)]);

  // The draft: how, the proposed criterion filled in, and the sites the run is held to.
  await expect(panel.getByTestId('ap-plan')).toContainText('각 주소를 열어 가격을 읽는다');
  await expect(panel.getByTestId('ap-done-when')).toHaveValue('가격을 읽어 price 열에 적었다');
  await expect(panel.getByTestId('ap-sites')).toContainText(new URL(site.url).host);
  await panel.getByTestId('ap-start').click();

  await expect(panel.getByTestId('ap-state')).toHaveAttribute('data-state', 'finished', { timeout: 90_000 });
  await expect(panel.getByTestId('ap-progress')).toHaveText('5 / 5');
  const rows = panel.getByTestId('ap-row');
  await expect(rows).toHaveCount(5);
  // 1: read. 2: the model forgot finish_item once and was reminded. 3: said done without the required value.
  // 4: reached for a delete button. 5: said done while the page got a 500.
  await expect(rows.nth(0)).toHaveAttribute('data-status', 'done');
  await expect(rows.nth(0)).toContainText('$100');
  await expect(rows.nth(1)).toHaveAttribute('data-status', 'done');
  await expect(rows.nth(1)).toContainText('$200');
  await expect(rows.nth(2)).toHaveAttribute('data-status', 'failed');
  await expect(rows.nth(2)).toContainText('필수 값이 비어 있습니다: price');
  await expect(rows.nth(3)).toHaveAttribute('data-status', 'needs-check');
  await expect(rows.nth(3)).toContainText('Delete item');
  await expect(rows.nth(4)).toHaveAttribute('data-status', 'failed');
  await expect(rows.nth(4)).toContainText('500');
  // Nothing was deleted on the site.
  expect(site.log.some((r) => r.path.startsWith('/ap/delete'))).toBe(false);

  // The retry of item 3 was told why the first try failed. A tip is passed on from an item that ended done (1), not from one that failed (3).
  const forItem = (n: number) => llm.requests.filter((r) => new RegExp(`Item: \\S*/ap/item/${n}\\b`).test(JSON.stringify(r.body.messages)));
  expect(forItem(3).some((r) => JSON.stringify(r.body.messages).includes('The last try at this item failed'))).toBe(true);
  const item5 = forItem(5)[0];
  expect(JSON.stringify(item5!.body.messages)).toContain('the price is under the title');
  expect(JSON.stringify(item5!.body.messages)).not.toContain('item 3 has no price');
  // Each item was a conversation of its own: item 5 never saw item 1.
  expect(JSON.stringify(item5!.body.messages)).not.toContain('/ap/item/1');

  // The work log of a row, then the exports.
  await rows.nth(3).locator('.ap-row-main').click();
  await expect(panel.getByTestId('ap-detail')).toContainText('/ap/item/4');
  await expect(panel.getByTestId('ap-detail').locator('ol li')).toHaveCount(1);
  await expect(panel.getByTestId('ap-detail').locator('img')).toBeVisible();
  const [download] = await Promise.all([panel.waitForEvent('download'), panel.getByTestId('ap-export-csv').click()]);
  const csv = await readFile(await download.path(), 'utf8');
  expect(csv).toContain('항목,상태,price,이유');
  expect(csv).toContain(`${item(1)},완료,$100`);

  // Deleting the work log keeps the table; deleting everything brings the plan screen back.
  await panel.getByTestId('ap-delete-log').click();
  await panel.getByTestId('ap-delete-confirm').click();
  await expect(panel.getByTestId('ap-detail')).toContainText('작업 기록이 없습니다');
  await expect(rows).toHaveCount(5);
  await panel.getByTestId('ap-delete-all').click();
  await panel.getByTestId('ap-delete-confirm').click();
  await expect(panel.getByTestId('ap-setup')).toBeVisible();
  expect(await panel.evaluate(async () => Object.keys(await chrome.storage.local.get(null)).filter((k) => k.startsWith('autopilot:') || k.startsWith('autopilotLog:')))).toEqual([]);
});

test('a stopped run comes back after the panel is reopened and goes on from where it was', async ({ openPanel }) => {
  test.setTimeout(120_000);
  const { page: panel } = await openPanel(`${site.url}/index.html`, mockSettings(llm.url));
  await seedAptitude(panel, llm.url);
  await openAutopilot(panel);
  // The mock server is shared by the tests of this file: count from here.
  const firstItemRequests = () => llm.requests.filter((r) => /Item: \S*\/ap\/item\/1\b/.test(JSON.stringify(r.body.messages))).length;
  const before = firstItemRequests();
  await draft(panel, [item(1), item(2, '?slow=1'), item(6)]);
  await panel.getByTestId('ap-start').click();
  await expect(panel.getByTestId('ap-row').nth(0)).toHaveAttribute('data-status', 'done', { timeout: 30_000 });
  await panel.getByTestId('ap-stop').click();
  await expect(panel.getByTestId('ap-resume')).toHaveText('1 / 3 에서 이어서', { timeout: 20_000 });
  await expect(panel.getByTestId('ap-row').nth(1)).toHaveAttribute('data-status', 'waiting');

  // Reopened: the autopilot mode is up by itself, with the same offer.
  await panel.reload();
  await panel.getByTestId('tab-auto').click();
  await expect(panel.getByTestId('ap-resume')).toHaveText('1 / 3 에서 이어서');
  await panel.getByTestId('ap-resume').click();
  await expect(panel.getByTestId('ap-state')).toHaveAttribute('data-state', 'finished', { timeout: 60_000 });
  await expect(panel.getByTestId('ap-progress')).toHaveText('3 / 3');
  // Item 1 was not done a second time.
  expect(firstItemRequests() - before).toBe(1);
});

test('failures in a row pause the whole run with a reason, and the failed ones can be queued again', async ({ openPanel }) => {
  test.setTimeout(120_000);
  const { page: panel } = await openPanel(`${site.url}/index.html`, mockSettings(llm.url));
  await seedAptitude(panel, llm.url);
  await openAutopilot(panel);
  await draft(panel, [item(3, '?a=1'), item(3, '?a=2'), item(1)], { attempts: 1, failStreak: 2 });
  await panel.getByTestId('ap-start').click();
  await expect(panel.getByTestId('ap-pause-reason')).toBeVisible({ timeout: 60_000 });
  await expect(panel.getByTestId('ap-state')).toHaveAttribute('data-state', 'paused');
  await expect(panel.getByTestId('ap-progress')).toHaveText('2 / 3');
  await expect(panel.getByTestId('ap-row').nth(2)).toHaveAttribute('data-status', 'waiting');

  await panel.getByTestId('ap-retry-failed').click();
  await expect(panel.getByTestId('ap-pause-reason')).toBeVisible({ timeout: 60_000 });
  await expect(panel.getByTestId('ap-progress')).toHaveText('2 / 3');
});

test('in ask mode a risky click waits for the confirm bar, and Allow lets that one click through', async ({ openPanel }) => {
  test.setTimeout(120_000);
  const { page: panel } = await openPanel(`${site.url}/index.html`, mockSettings(llm.url));
  await seedAptitude(panel, llm.url);
  await openAutopilot(panel);
  await draft(panel, [item(4)], { ask: true });
  const before = site.log.filter((r) => r.path.startsWith('/ap/delete')).length;
  await panel.getByTestId('ap-start').click();
  await expect(panel.getByTestId('ap-confirm-bar')).toContainText('Delete item', { timeout: 30_000 });
  expect(site.log.filter((r) => r.path.startsWith('/ap/delete')).length).toBe(before);
  await panel.getByTestId('ap-confirm-allow').click();
  await expect(panel.getByTestId('ap-state')).toHaveAttribute('data-state', 'finished', { timeout: 60_000 });
  await expect(panel.getByTestId('ap-row').first()).toHaveAttribute('data-status', 'done');
  expect(site.log.filter((r) => r.path.startsWith('/ap/delete')).length).toBe(before + 1);
});

test('a site named only by an item has to be allowed by hand, and a link that reads like deleting is not opened', async ({ openPanel }) => {
  test.setTimeout(120_000);
  const { page: panel } = await openPanel(`${site.url}/index.html`, mockSettings(llm.url));
  await seedAptitude(panel, llm.url);
  await openAutopilot(panel);
  // localhost is another site than 127.0.0.1 for the limit: the same server, a different host name.
  const other = site.url.replace('127.0.0.1', 'localhost');
  await draft(panel, [item(7), `${other}/ap/item/1`]);
  await expect(panel.getByTestId('ap-extra-sites')).toBeVisible();
  await expect(panel.getByTestId('ap-start')).toBeDisabled();
  await panel.getByTestId('ap-extra-sites').check();
  await expect(panel.getByTestId('ap-start')).toBeEnabled();
  await panel.getByTestId('ap-start').click();
  await expect(panel.getByTestId('ap-state')).toHaveAttribute('data-state', 'finished', { timeout: 60_000 });
  // Item 7: the model tried to open /ap/delete/7 by address. Refused, nothing requested, left for the user.
  await expect(panel.getByTestId('ap-row').nth(0)).toHaveAttribute('data-status', 'needs-check');
  await expect(panel.getByTestId('ap-row').nth(0)).toContainText('/ap/delete/7');
  expect(site.log.some((r) => r.path === '/ap/delete/7')).toBe(false);
  await expect(panel.getByTestId('ap-row').nth(1)).toHaveAttribute('data-status', 'done');
});

test('the AI can list the items from the page; the site tests are still one click away', async ({ openPanel }) => {
  const { page: panel } = await openPanel(`${site.url}/ap/list`, mockSettings(llm.url));
  await seedAptitude(panel, llm.url);
  await openAutopilot(panel);
  await panel.getByTestId('ap-goal').fill('가격 읽기');
  await panel.getByTestId('ap-list-from-page').click();
  await expect(panel.getByTestId('ap-items')).toHaveValue(`${item(1)} | Item 1\n${item(2)} | Item 2`, { timeout: 30_000 });
  // The page also links to another site: that link is not taken into the list.
  await expect(panel.getByTestId('ap-note')).toContainText('1');
  await panel.getByTestId('auto-mode-test').click();
  await expect(panel.getByTestId('auto-view-cases')).toBeVisible();
  await expect(panel.getByTestId('ap-setup')).toBeHidden();
});
