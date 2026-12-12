import { expect, mockSettings, openSettings, test } from './fixtures';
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
  await openSettings(page, 'vault');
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
  await openSettings(page, 'vault');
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
  await openSettings(page, 'vault');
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
  await openSettings(page, 'vault');
  await page.getByTestId('vault-passphrase').fill('correct horse battery');
  await page.getByTestId('vault-unlock-btn').click();
  await expect(page.getByTestId('vault-autolock')).toHaveValue('30');

  await page.getByTestId('vault-keep-open').check();
  await expect(page.getByTestId('vault-autolock')).toHaveCount(0);
  // Remembered: still on after the panel is opened again, and the vault is still unlocked.
  await page.reload();
  await openSettings(page, 'vault');
  await expect(page.getByTestId('vault-keep-open')).toBeChecked();
  await expect(page.getByTestId('login-section')).toBeVisible();

  await page.getByTestId('vault-keep-open').uncheck();
  await expect(page.getByTestId('vault-autolock')).toHaveValue('30');
});

test('identity profiles are a Korean-only section with no site to type', async ({ openPanel }) => {
  const english = await openPanel(site.url, { ...mockSettings(llm.url), language: 'en' });
  await openSettings(english.page, 'vault');
  await english.page.getByTestId('vault-passphrase').fill('correct horse battery');
  await english.page.getByTestId('vault-unlock-btn').click();
  await expect(english.page.getByTestId('login-name')).toBeVisible();
  await expect(english.page.getByTestId('identity-label')).toHaveCount(0);

  const { page } = await openPanel(site.url, mockSettings(llm.url));
  await openSettings(page, 'vault');
  await expect(page.getByTestId('identity-label')).toBeVisible();
  await expect(page.getByTestId('identity-origins')).toHaveCount(0);
  await page.getByTestId('identity-label').fill('내 정보');
  await page.getByTestId('identity-name').fill('홍길동');
  await page.getByTestId('identity-birth').fill('19900101');
  await page.getByTestId('identity-phone').fill('01012345678');
  await page.getByTestId('identity-add-btn').click();

  await expect(page.getByTestId('identity-profile')).toContainText('홍*동');
});

test('the AI logs in with a saved login: a locked vault is opened in the chat, and the password never reaches the model', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/', mockSettings(llm.url));
  await openSettings(page, 'vault');
  await page.getByTestId('vault-passphrase').fill('correct horse battery');
  await page.getByTestId('vault-unlock-btn').click();
  await page.getByTestId('login-name').fill('연습 사이트');
  await page.getByTestId('login-id').fill('saved@example.com');
  await page.getByTestId('login-password').fill('pw-saved-789');
  await page.getByTestId('login-origins').fill(new URL(site.url).origin);
  await page.getByTestId('login-save-btn').click();
  await expect(page.getByTestId('login-entry')).toContainText('연습 사이트');
  await page.getByTestId('vault-lock-btn').click();
  await page.getByTestId('tab-chat').click();

  const before = llm.requests.length;
  await page.getByTestId('chat-input').fill('로그인해줘 scenario:savedlogin');
  await page.getByTestId('send').click();
  // Locked: the chat asks for the vault password, saying what it is for, and nothing is filled yet.
  await expect(page.getByTestId('vault-unlock-bar')).toContainText('저장된 로그인');
  await expect(page.getByTestId('vault-unlock-bar')).toContainText(new URL(site.url).origin);
  await expect(target.locator('input[type=password]')).toHaveValue('');
  await page.getByTestId('vault-unlock-password').fill('correct horse battery');
  await page.getByTestId('vault-unlock-submit').click();
  await expect(page.getByTestId('vault-unlock-bar')).toHaveCount(0);

  await expect(page.getByTestId('msg-assistant').last()).toHaveText('저장된 로그인: 성공');
  await expect(target.locator('body')).toContainText('Welcome saved@example.com');
  // The password went from the vault to the page only.
  expect(JSON.stringify(llm.requests.slice(before))).not.toContain('pw-saved-789');
  await expect(page.locator('body')).not.toContainText('pw-saved-789');

  // Open now: the next login needs no question.
  await page.getByTestId('new-chat').click();
  await target.goto(site.url + '/');
  await page.getByTestId('chat-input').fill('다시 로그인해줘 scenario:savedlogin');
  await page.getByTestId('send').click();
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('저장된 로그인: 성공');
  expect(await page.getByTestId('vault-unlock-bar').count()).toBe(0);
});
