import { expect, mockSettings, test } from './fixtures';
import { startMockLLM, startSite } from './servers';

/** Saving, showing and editing logins and identity profiles in Settings → Vault. Made-up values only. */
let llm: Awaited<ReturnType<typeof startMockLLM>>;
let site: Awaited<ReturnType<typeof startSite>>;

test.beforeAll(async () => {
  llm = await startMockLLM();
  site = await startSite();
});
test.afterAll(() => {
  llm.close();
  site.close();
});

test('a login is saved in one step, hidden until shown, and can be edited', async ({ openPanel }) => {
  const { page } = await openPanel(site.url, mockSettings(llm.url));
  await page.getByTestId('tab-settings').click();
  await page.getByTestId('vault-passphrase').fill('correct horse battery');
  await page.getByTestId('vault-unlock-btn').click();

  await page.getByTestId('login-name').fill('네이버');
  await page.getByTestId('login-id').fill('gildong');
  await page.getByTestId('login-password').fill('pw-first-123');
  await page.getByTestId('login-origins').fill('https://nid.naver.com');
  await page.getByTestId('login-save-btn').click();

  const card = page.getByTestId('login-entry');
  await expect(card).toContainText('네이버');
  await expect(card).toContainText('naver_id · naver_pw');
  await expect(card).not.toContainText('gildong');
  await expect(card).not.toContainText('pw-first-123');
  await page.getByTestId('login-reveal').click();
  await expect(page.getByTestId('login-values')).toContainText('gildong');
  await expect(page.getByTestId('login-values')).toContainText('pw-first-123');
  // Stored as the two ordinary entries the AI's fill_saved uses; not listed again as single values.
  await expect(page.getByTestId('vault-entry')).toHaveCount(0);
  const stored = await page.evaluate(async () => JSON.stringify(await chrome.storage.local.get(null)));
  expect(stored).not.toContain('gildong');
  expect(stored).not.toContain('pw-first-123');

  await page.getByTestId('login-edit').click();
  await expect(page.getByTestId('login-id')).toHaveValue('gildong');
  await page.getByTestId('login-password').fill('pw-second-456');
  await page.getByTestId('login-save-btn').click();

  await expect(card).toHaveCount(1);
  await expect(page.getByTestId('login-values')).toContainText('pw-second-456');
  await expect(page.getByTestId('login-values')).not.toContainText('pw-first-123');
});

test('a login is refused for an http site or a name that shows the id', async ({ openPanel }) => {
  const { page } = await openPanel(site.url, mockSettings(llm.url));
  await page.getByTestId('tab-settings').click();
  await page.getByTestId('vault-passphrase').fill('correct horse battery');
  await page.getByTestId('vault-unlock-btn').click();

  await page.getByTestId('login-name').fill('gildong 계정');
  await page.getByTestId('login-id').fill('gildong');
  await page.getByTestId('login-password').fill('pw-first-123');
  await page.getByTestId('login-origins').fill('http://nid.naver.com');
  await page.getByTestId('login-save-btn').click();
  await expect(page.getByTestId('login-error')).toContainText('https://');

  await page.getByTestId('login-origins').fill('https://nid.naver.com');
  await page.getByTestId('login-save-btn').click();
  await expect(page.getByTestId('login-error')).toContainText('AI에게 보입니다');
  await expect(page.getByTestId('login-entry')).toHaveCount(0);
});

test('an identity profile can be shown in full and edited, keeping its id', async ({ openPanel }) => {
  const { page } = await openPanel(site.url, mockSettings(llm.url));
  await page.getByTestId('tab-settings').click();
  await page.getByTestId('vault-passphrase').fill('correct horse battery');
  await page.getByTestId('vault-unlock-btn').click();
  await page.getByTestId('identity-label').fill('내 정보');
  await page.getByTestId('identity-name').fill('홍길동');
  await page.getByTestId('identity-birth').fill('19900101');
  await page.getByTestId('identity-phone').fill('01012345678');
  await page.getByTestId('identity-add-btn').click();
  const card = page.getByTestId('identity-profile');
  await expect(card).toContainText('010-****-5678');

  await page.getByTestId('identity-reveal').click();
  await expect(card).toContainText('홍길동');
  await expect(card).toContainText('01012345678');

  await page.getByTestId('identity-edit').click();
  await expect(page.getByTestId('identity-name')).toHaveValue('홍길동');
  await page.getByTestId('identity-phone').fill('01099998888');
  await page.getByTestId('identity-add-btn').click();

  await expect(card).toHaveCount(1);
  await expect(card).toContainText('01099998888');
});

test('"keep open" turns the idle lock off and back on', async ({ openPanel }) => {
  const { page } = await openPanel(site.url, mockSettings(llm.url));
  await page.getByTestId('tab-settings').click();
  await page.getByTestId('vault-passphrase').fill('correct horse battery');
  await page.getByTestId('vault-unlock-btn').click();
  await expect(page.getByTestId('vault-autolock')).toHaveValue('30');

  await page.getByTestId('vault-keep-open').check();
  await expect(page.getByTestId('vault-autolock')).toHaveCount(0);
  // Remembered: still on after the panel is opened again, and the vault is still unlocked.
  await page.reload();
  await page.getByTestId('tab-settings').click();
  await expect(page.getByTestId('vault-keep-open')).toBeChecked();
  await expect(page.getByTestId('login-section')).toBeVisible();

  await page.getByTestId('vault-keep-open').uncheck();
  await expect(page.getByTestId('vault-autolock')).toHaveValue('30');
});

test('identity profiles are a Korean-only section, picked by site name instead of typed addresses', async ({ openPanel }) => {
  const english = await openPanel(site.url, { ...mockSettings(llm.url), language: 'en' });
  await english.page.getByTestId('tab-settings').click();
  await english.page.getByTestId('vault-passphrase').fill('correct horse battery');
  await english.page.getByTestId('vault-unlock-btn').click();
  await expect(english.page.getByTestId('login-name')).toBeVisible();
  await expect(english.page.getByTestId('identity-label')).toHaveCount(0);

  const { page } = await openPanel(site.url, mockSettings(llm.url));
  await page.getByTestId('tab-settings').click();
  await expect(page.getByTestId('identity-label')).toBeVisible();
  await expect(page.getByTestId('identity-site-plus.gov.kr')).toBeChecked();
  await page.getByTestId('identity-site-easysign.anyid.go.kr').uncheck();
  await page.getByTestId('identity-label').fill('내 정보');
  await page.getByTestId('identity-name').fill('홍길동');
  await page.getByTestId('identity-birth').fill('19900101');
  await page.getByTestId('identity-phone').fill('01012345678');
  await page.getByTestId('identity-add-btn').click();

  const card = page.getByTestId('identity-profile');
  await expect(card).toContainText('정부24');
  await expect(card).not.toContainText('간편인증 창');
});
