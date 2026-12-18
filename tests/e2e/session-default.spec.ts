import { expect, mockSettings, test } from './fixtures';
import { startMockLLM, startSite } from './servers';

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
  await expect(notice).toContainText('터미널 위치 변경');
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
  await expect(view.getByTestId('work-target')).toBeVisible();
  // The project row comes first, then the work-target row (session-screen §2.4).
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
