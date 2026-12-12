import { writeFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { expect, mockSettings, openSettings, test } from './fixtures';
import { startMockLLM, startSite } from './servers';

// The Permissions screen in the real extension: "Don't ask", the clickable chips, the user's own
// button rules (from the screen and from the approval card) and a backup that would change them.
let site: Awaited<ReturnType<typeof startSite>>;
let llm: Awaited<ReturnType<typeof startMockLLM>>;
let origin: string;

test.beforeAll(async () => {
  site = await startSite();
  llm = await startMockLLM();
  origin = new URL(site.url).origin;
});
test.afterAll(() => {
  site.close();
  llm.close();
});

/** Has the mock model press a button of the test page. */
async function press(page: Page, button: string) {
  await page.getByTestId('tab-chat').click();
  await page.getByTestId('new-chat').click();
  await page.getByTestId('chat-input').fill(`scenario:press:${button}`);
  await page.getByTestId('send').click();
}

/** The run is over: the input is back. */
const runDone = (page: Page) => expect(page.getByTestId('send')).toBeVisible();

const stored = (page: Page, key: string) => page.evaluate(async (k) => (await chrome.storage.local.get(k))[k], key);

test('"Don\'t ask" says what is still asked, then presses Pay without a question while a password form is still asked', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/autoallow', mockSettings(llm.url));
  await openSettings(page, 'autoallow');
  await page.getByTestId('autonomy-full').click();
  const warning = page.getByTestId('autonomy-full-warning');
  await expect(page.getByTestId('autonomy-full-unasked')).toContainText('결제·구매');
  await expect(page.getByTestId('autonomy-full-still-asked')).toContainText('비밀번호·카드 입력 양식');
  await expect(page.getByTestId('autonomy-full-still-asked')).toContainText('JavaScript 실행');
  await expect(page.getByTestId('autonomy-full-still-asked')).toContainText('파일 올리기');
  await expect(page.getByTestId('autonomy-full-still-asked')).toContainText('Recon 재전송');
  await warning.getByTestId('autonomy-full-confirm').click();
  await expect(page.getByTestId('autonomy-full')).toBeChecked();
  await expect.poll(() => stored(page, 'autonomy')).toBe('full');
  await expect(page.getByTestId('autonomy-unasked')).toContainText('계정·본인인증');
  await expect(page.getByTestId('autonomy-asked')).toHaveText('파일 올리기');

  await press(page, 'Pay now');
  await expect(page.getByTestId('msg-assistant').last()).toContainText("Auto-allowed without asking the user (rule: don't ask · pay/buy)");
  await expect(target.locator('#paid')).toHaveText('1');
  await expect(page.getByTestId('confirm-bar')).toHaveCount(0);

  await press(page, 'Send login');
  await expect(page.getByTestId('confirm-bar')).toContainText('Send login');
  await page.getByTestId('confirm-deny').click();
  await runDone(page);
  await expect(target.locator('#logged')).toHaveText('0');
});

test('a clicked chip moves its kind, shows the level as Custom, and changes what is asked', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/autoallow', mockSettings(llm.url));
  await openSettings(page, 'autoallow');
  const pay = page.getByTestId('autonomy-chip-pay');
  await expect(pay).toHaveAttribute('aria-pressed', 'false');
  await expect(pay).toHaveAccessibleName('결제·구매');
  // Operated from the keyboard, as a button.
  await pay.focus();
  await page.keyboard.press('Space');
  // Pay is hard to undo: a second press, and focus lands on the safe answer.
  await expect(page.getByTestId('autonomy-chip-warning')).toContainText('결제·구매');
  await expect(page.getByTestId('autonomy-chip-keep')).toBeFocused();
  await page.getByTestId('autonomy-chip-confirm').click();
  await expect(page.getByTestId('autonomy-custom')).toBeChecked();
  await expect(page.getByTestId('autonomy-chip-pay')).toHaveAttribute('aria-pressed', 'true');
  // Focus follows the moved chip.
  await expect(page.getByTestId('autonomy-chip-pay')).toBeFocused();
  await expect(page.getByTestId('autonomy-unasked')).toContainText('결제·구매');
  await expect.poll(() => stored(page, 'autonomyKinds')).toEqual(['pay']);

  await press(page, 'Subscribe');
  await expect(page.getByTestId('msg-assistant').last()).toContainText('Auto-allowed without asking the user (rule: custom · pay/buy)');
  await expect(target.locator('#subscribed')).toHaveText('1');

  // Back the other way: asked again. A named level replaces the custom set.
  await openSettings(page, 'autoallow');
  await page.getByTestId('autonomy-chip-pay').click();
  await expect(page.getByTestId('autonomy-asked')).toContainText('결제·구매');
  await press(page, 'Subscribe');
  await expect(page.getByTestId('confirm-bar')).toContainText('Subscribe');
  await page.getByTestId('confirm-deny').click();
  await runDone(page);
  await openSettings(page, 'autoallow');
  await page.getByTestId('autonomy-mid').click();
  await expect(page.getByTestId('autonomy-mid')).toBeChecked();
  await expect(page.getByTestId('autonomy-custom')).toHaveCount(0);
  await expect.poll(() => stored(page, 'autonomyKinds')).toBeUndefined();
});

test('a rule made from the approval card stops the next question for that button on that site only', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/autoallow', mockSettings(llm.url));
  await press(page, 'Subscribe');
  await expect(page.getByTestId('confirm-bar')).toContainText('Subscribe');
  await page.getByTestId('confirm-allow-rule').click();
  await runDone(page);
  await expect(target.locator('#subscribed')).toHaveText('1');
  await expect.poll(() => stored(page, 'allowRules')).toEqual([expect.objectContaining({ site: origin, text: 'Subscribe', effect: 'allow' })]);

  await press(page, 'Subscribe');
  await expect(page.getByTestId('msg-assistant').last()).toContainText(`Auto-allowed without asking the user (the user's rule: "Subscribe" on ${origin})`);
  await expect(target.locator('#subscribed')).toHaveText('2');
  await expect(page.getByTestId('confirm-bar')).toHaveCount(0);

  // Another button on the same site is still asked.
  await press(page, 'Pay now');
  await expect(page.getByTestId('confirm-bar')).toContainText('Pay now');
  await page.getByTestId('confirm-deny').click();
  await runDone(page);

  // The same button on another site is still asked.
  await target.goto(site.url.replace('127.0.0.1', 'localhost') + '/autoallow');
  await press(page, 'Subscribe');
  await expect(page.getByTestId('confirm-bar')).toContainText('Subscribe');
  await page.getByTestId('confirm-deny').click();
  await runDone(page);
  await expect(target.locator('#subscribed')).toHaveText('0');

  // The screen lists the rule, and the record names it.
  await openSettings(page, 'autoallow');
  await expect(page.getByTestId('rule-row')).toContainText('Subscribe');
  await page.getByTestId('auto-allow-log-fold').locator('summary').click();
  await expect(page.getByTestId('auto-allow-log-row').first()).toContainText(`규칙: "Subscribe" · ${origin}`);
});

test('an "always refuse" rule from the screen stops the press, even at "Don\'t ask"', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/autoallow', mockSettings(llm.url));
  await openSettings(page, 'autoallow');
  await page.getByTestId('autonomy-full').click();
  await page.getByTestId('autonomy-full-confirm').click();
  await page.getByTestId('rule-add').click();
  await page.getByTestId('rule-site').fill(origin);
  await page.getByTestId('rule-text').fill('delete');
  await page.getByTestId('rule-effect').selectOption('refuse');
  await page.getByTestId('rule-save').click();
  await expect(page.getByTestId('rule-row')).toContainText('항상 거절');

  await press(page, 'Delete post');
  await runDone(page);
  await expect(page.getByTestId('confirm-bar')).toHaveCount(0);
  await expect(target.locator('#deleted')).toHaveText('0');
  // Other buttons still run right away.
  await press(page, 'Send message');
  await expect(page.getByTestId('msg-assistant').last()).toContainText('Auto-allowed');
  await expect(target.locator('#sent')).toHaveText('1');
});

test('an import that would turn on "Don\'t ask" or add rules shows them for review', async ({ openPanel }, testInfo) => {
  const { page } = await openPanel(site.url + '/autoallow', mockSettings(llm.url));
  const file = testInfo.outputPath('permissions-backup.json');
  await writeFile(
    file,
    JSON.stringify({
      app: 'palinurus',
      version: 1,
      settings: { providers: [] },
      permissions: { level: 'full', kinds: [], rules: [{ id: 'x', site: '*.example.com', text: 'Subscribe', effect: 'allow' }] },
    }),
  );
  await openSettings(page, 'backup');
  await page.getByTestId('backup-import').setInputFiles(file);
  const confirm = page.getByTestId('backup-security-confirm');
  await expect(confirm).toContainText('권한 단계: 매번 묻기 → 묻지 않기');
  await expect(confirm).toContainText('새 버튼 규칙: *.example.com · "Subscribe" · 바로 실행');
  expect(await stored(page, 'autonomy')).toBeUndefined();

  // Keeping the security settings keeps the level and the rules as they were.
  await confirm.getByTestId('backup-confirm-safe-only').click();
  await expect(confirm).toHaveCount(0);
  expect(await stored(page, 'autonomy')).toBeUndefined();
  expect(await stored(page, 'allowRules')).toBeUndefined();

  await page.getByTestId('backup-import').setInputFiles(file);
  await page.getByTestId('backup-confirm-apply-all').click();
  await expect.poll(() => stored(page, 'autonomy')).toBe('full');
  expect(await stored(page, 'allowRules')).toEqual([{ id: 'x', site: '*.example.com', text: 'Subscribe', effect: 'allow' }]);
  await openSettings(page, 'autoallow');
  await expect(page.getByTestId('autonomy-full')).toBeChecked();
  await expect(page.getByTestId('rule-row')).toContainText('*.example.com');
});
