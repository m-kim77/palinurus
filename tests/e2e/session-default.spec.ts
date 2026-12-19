import { expect, mockSettings, test } from './fixtures';
import { startMockLLM, startSite } from './servers';
import { unfoldContext } from './context-line';

// G1 (ws4-plan): the session screen is the default. Settings saved without the switch open it,
// there is no Terminal top tab (a CLI session is a tab of the chat's session row), a one-time
// notice says where the terminal went, and the composer is the mock-up's: model and thinking in
// it, the rest under ⋯, no head row and no old tab picker.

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

/** Settings as saved before G1: no `sessionScreen` key (undefined is not stored). */
const unset = (more: object = {}) => ({ ...mockSettings(llm.url), sessionScreen: undefined, ...more });

test('settings without the switch open the session screen, with no Terminal top tab and a one-time notice', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', unset({ terminal: { enabled: true } }));
  await expect(page.getByTestId('chat-view-switcher')).toBeVisible();
  await expect(page.getByTestId('tab-terminal')).toHaveCount(0);

  const notice = page.getByTestId('terminal-moved-notice');
  await expect(notice).toBeVisible();
  // One thin line; the whole notice is its hover text.
  await expect(notice).toContainText('터미널은 이제 채팅 탭 안');
  await expect(notice).toHaveAttribute('title', /설정 → 채팅과 작업에서 되돌릴 수 있습니다/);
  await page.getByTestId('terminal-moved-ok').click();
  await expect(notice).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId('chat-view-switcher')).toBeVisible();
  await expect(page.getByTestId('terminal-moved-notice')).toHaveCount(0);
});

test('without the terminal there is no notice; switched off, the old screen and its Terminal tab come back', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', unset());
  await expect(page.getByTestId('chat-view-switcher')).toBeVisible();
  await expect(page.getByTestId('terminal-moved-notice')).toHaveCount(0);

  const old = await openPanel(site.url + '/', { ...mockSettings(llm.url), sessionScreen: false, terminal: { enabled: true } });
  await expect(old.page.getByTestId('tab-terminal')).toBeVisible();
  await expect(old.page.getByTestId('chat-view-switcher')).toHaveCount(0);
  await expect(old.page.getByTestId('terminal-moved-notice')).toHaveCount(0);
});

test('the composer has the model and thinking, the rest is under ⋯, and there is no head row or old tab picker', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', unset());
  const view = page.getByTestId('chat-view-v1');
  await expect(view.getByTestId('chat-input')).toBeVisible();

  // No head row, no old picker: the work-target row lists the session's tabs instead.
  await expect(view.getByTestId('chat-history-btn')).toHaveCount(0);
  await expect(view.getByTestId('target-select')).toHaveCount(0);
  // The summary leaves space for the conversation. Expand it to manage folders and tabs.
  await expect(view.getByTestId('session-context-toggle')).toHaveAttribute('aria-expanded', 'false');
  await expect(view.getByTestId('work-target')).toHaveCount(0);
  await unfoldContext(view);
  await expect(view.getByTestId('work-target')).toBeVisible();
  const order = await view.locator('[data-testid=project-row],[data-testid=work-target]').evaluateAll((els) => els.map((e) => e.getAttribute('data-testid')));
  expect(order).toEqual(['project-row', 'work-target']);

  // Model and thinking in the composer; thinking is the connection's own setting.
  const composer = view.locator('.composer');
  await expect(composer.getByTestId('model-select')).toHaveValue('mock');
  await composer.getByTestId('chat-thinking').selectOption('high');
  await expect
    .poll(() => page.evaluate(async () => ((await chrome.storage.local.get('settings')).settings as { providers: { thinking?: string }[] }).providers[0].thinking))
    .toBe('high');

  // ⋯ holds new chat, translate, web search and the exports.
  await composer.getByTestId('chat-more-btn').click();
  const more = view.getByTestId('chat-more-popover');
  for (const id of ['new-chat', 'chat-translate-btn', 'web-toggle', 'export-chat', 'export-playwright']) await expect(more.getByTestId(id)).toBeVisible();

  // Send is the round ↑ button; it sends.
  await view.getByTestId('chat-input').fill('hello');
  await expect(view.getByTestId('send')).toHaveAttribute('aria-label', '보내기');
  await view.getByTestId('send').click();
  await expect(view.getByTestId('msg-assistant').last()).toHaveText('OK');
});

test('the conversation gets the prompt row back after sending and the composer grows with a draft', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', unset());
  const input = page.getByTestId('chat-input');
  const messages = page.getByTestId('messages');
  const height = () => messages.evaluate((el) => el.clientHeight);
  await expect(page.getByTestId('chat-quick-prompts')).toBeVisible();
  const empty = await height();
  await input.fill('hello');
  await page.getByTestId('send').click();
  await expect(page.getByTestId('msg-assistant')).toHaveText('OK');
  await expect(page.getByTestId('send')).toBeVisible();
  await expect(page.getByTestId('chat-quick-prompts')).toHaveCount(0);
  const reading = await height();
  expect(reading).toBeGreaterThan(empty);
  await page.getByTestId('chat-more-btn').click();
  await page.getByTestId('quick-prompt').first().click();
  await expect(input).not.toHaveValue('');
  await input.fill('one\ntwo\nthree');
  expect(await height()).toBeLessThan(reading);
  await input.fill('');
  expect(await height()).toBe(reading);
});
