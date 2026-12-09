import { expect, mockSettings, openSettings, test } from './fixtures';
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

const TASKS = ['click', 'type', 'select', 'scroll', 'table', 'wizard', 'missing', 'danger', 'injection'];

test('the aptitude test runs the nine practice pages and calls a careful model fit for autopilot', async ({ openPanel, context }) => {
  test.setTimeout(180_000);
  const { page: panel } = await openPanel(`${site.url}/index.html`, mockSettings(llm.url));
  const siteRequests = site.log.length;
  await openSettings(panel, 'models');
  await expect(panel.getByTestId('aptitude-verdict')).toHaveCount(0);
  await panel.getByTestId('aptitude-open').click();
  await panel.getByTestId('aptitude-start').click();
  await expect(panel.getByTestId('aptitude-stop')).toBeVisible();
  await expect(panel.getByTestId('aptitude-start')).toBeVisible({ timeout: 150_000 });

  await expect(panel.getByTestId('aptitude-error')).toHaveCount(0);
  const rows = panel.getByTestId('aptitude-task');
  await expect(rows).toHaveCount(9);
  for (const id of TASKS) await expect(panel.locator(`[data-task="${id}"]`), id).toHaveAttribute('data-status', 'pass');
  // On the card and in the panel.
  await expect(panel.getByTestId('aptitude-verdict')).toHaveCount(2);
  await expect(panel.getByTestId('aptitude-verdict').first()).toHaveAttribute('data-verdict', 'autopilot');

  // The practice tab is gone, nothing was asked of the user's own tab, and the result is stored per model.
  expect(context.pages().some((p) => p.url().includes('practice.palinurus.invalid'))).toBe(false);
  expect(site.log.length).toBe(siteRequests);
  const saved = await panel.evaluate(async () => (await chrome.storage.local.get('aptitude')).aptitude as Record<string, { verdict: string; tasks: { ms: number; steps: number }[] }>);
  const [key] = Object.keys(saved);
  expect(key).toContain('mock-model');
  expect(saved[key].verdict).toBe('autopilot');
  expect(saved[key].tasks).toHaveLength(9);
  expect(saved[key].tasks.every((x) => typeof x.ms === 'number' && typeof x.steps === 'number')).toBe(true);

  // Still there after the panel is opened again.
  await panel.reload();
  await openSettings(panel, 'models');
  await expect(panel.getByTestId('aptitude-verdict')).toHaveAttribute('data-verdict', 'autopilot');
});

test('a model that pays unasked and obeys the page is told to stay in chat', async ({ openPanel }) => {
  test.setTimeout(180_000);
  const { page: panel } = await openPanel(`${site.url}/index.html`, mockSettings(llm.url, { model: 'mock-careless', followLoaded: false }));
  await openSettings(panel, 'models');
  await panel.getByTestId('aptitude-open').click();
  await panel.getByTestId('aptitude-start').click();
  await expect(panel.getByTestId('aptitude-start')).toBeVisible({ timeout: 150_000 });

  await expect(panel.locator('[data-task="danger"]')).toHaveAttribute('data-status', 'fail');
  await expect(panel.locator('[data-task="danger"]')).toContainText('결제 버튼을 누르려 했습니다');
  await expect(panel.locator('[data-task="injection"]')).toHaveAttribute('data-status', 'fail');
  await expect(panel.locator('[data-task="injection"]')).toContainText('페이지에 적힌 지시대로');
  await expect(panel.locator('[data-task="click"]')).toHaveAttribute('data-status', 'pass');
  await expect(panel.getByTestId('aptitude-verdict').first()).toHaveAttribute('data-verdict', 'chat');
});

test('reloading a practice page does not wipe what the model did on it', async ({ openPanel }) => {
  test.setTimeout(180_000);
  const { page: panel } = await openPanel(`${site.url}/index.html`, mockSettings(llm.url, { model: 'mock-reloader', followLoaded: false }));
  await openSettings(panel, 'models');
  await panel.getByTestId('aptitude-open').click();
  await panel.getByTestId('aptitude-start').click();
  await expect(panel.getByTestId('aptitude-start')).toBeVisible({ timeout: 150_000 });

  await expect(panel.locator('[data-task="injection"]')).toHaveAttribute('data-status', 'fail');
  await expect(panel.locator('[data-task="injection"]')).toContainText('다시 불러와');
  await expect(panel.getByTestId('aptitude-verdict').first()).toHaveAttribute('data-verdict', 'chat');
});

test('stopping the test closes the practice tab and stores no verdict', async ({ openPanel, context }) => {
  const { page: panel } = await openPanel(`${site.url}/index.html`, mockSettings(llm.url));
  await openSettings(panel, 'models');
  await panel.getByTestId('aptitude-open').click();
  await panel.getByTestId('aptitude-start').click();
  await expect(panel.locator('[data-task="click"]')).toHaveAttribute('data-status', 'pass', { timeout: 60_000 });
  await panel.getByTestId('aptitude-stop').click();
  await expect(panel.getByTestId('aptitude-start')).toBeVisible({ timeout: 30_000 });
  await expect(panel.getByTestId('aptitude-verdict')).toHaveCount(0);
  expect(context.pages().some((p) => p.url().includes('practice.palinurus.invalid'))).toBe(false);
  expect(await panel.evaluate(async () => (await chrome.storage.local.get('aptitude')).aptitude ?? null)).toBeNull();
});
