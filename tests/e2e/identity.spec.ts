import type { BrowserContext, Page } from '@playwright/test';
import { ask, expect, mockSettings, openSettings, test } from './fixtures';
import { EASYSIGN_ORIGIN, EASYSIGN_URL, easysignPage } from './fixtures/easysign';
import { startMockLLM } from './servers';

/**
 * Identity autofill against a stand-in for the government simple-auth window, served at its real
 * address by request interception: nothing reaches the real site, and no real identity is used.
 */
const NAME = '홍길동';
const BIRTH = '19900101';
const PHONE = '01012345678';
const VALUES = [NAME, BIRTH, PHONE, '12345678', '010-1234-5678'];

let llm: Awaited<ReturnType<typeof startMockLLM>>;

test.beforeAll(async () => {
  llm = await startMockLLM();
});
test.afterAll(() => llm.close());
test.beforeEach(() => {
  llm.requests.length = 0;
});

async function serveForm(context: BrowserContext, opts: Parameters<typeof easysignPage>[0] = {}) {
  await context.route(`${EASYSIGN_ORIGIN}/**`, (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: easysignPage(opts) }));
}

/** Creates the vault and one profile through the settings screen, as a user would. */
async function addProfile(page: Page, opts: { label?: string; phone?: string } = {}) {
  await openSettings(page, 'vault');
  await expect(page.getByTestId('vault-passphrase').or(page.getByTestId('identity-label'))).toBeVisible();
  if (await page.getByTestId('vault-passphrase').isVisible()) {
    await page.getByTestId('vault-passphrase').fill('correct horse battery');
    await page.getByTestId('vault-unlock-btn').click();
  }
  await page.getByTestId('identity-label').fill(opts.label ?? '내 정보');
  await page.getByTestId('identity-name').fill(NAME);
  await page.getByTestId('identity-birth').fill(BIRTH);
  await page.getByTestId('identity-phone').fill(opts.phone ?? PHONE);
  await page.getByTestId('identity-provider-naver').click();
  await page.getByTestId('identity-add-btn').click();
  await expect(page.getByTestId('identity-profile').filter({ hasText: opts.label ?? '내 정보' })).toBeVisible();
  await page.getByTestId('tab-chat').click();
}

const sent = (target: Page) => target.evaluate(() => (window as unknown as { __requests: Record<string, unknown>[] }).__requests);

test('the settings screen stores a profile and shows it only as hints', async ({ context, openPanel }) => {
  await serveForm(context);
  const { page } = await openPanel(EASYSIGN_URL, mockSettings(llm.url));

  await addProfile(page);
  await openSettings(page, 'vault');

  const card = page.getByTestId('identity-profile');
  await expect(card).toContainText('홍*동');
  await expect(card).toContainText('010-****-5678');
  await expect(card).not.toContainText(NAME);
  await expect(card).toContainText('네이버');
  const stored = await page.evaluate(async () => JSON.stringify(await chrome.storage.local.get(null)));
  for (const v of VALUES) expect(stored).not.toContain(v);
});

test('the settings screen refuses a bad birth date, and only warns about a label that is the name', async ({ context, openPanel }) => {
  await serveForm(context);
  const { page } = await openPanel(EASYSIGN_URL, mockSettings(llm.url));
  await openSettings(page, 'vault');
  await page.getByTestId('vault-passphrase').fill('correct horse battery');
  await page.getByTestId('vault-unlock-btn').click();

  await page.getByTestId('identity-label').fill(NAME);
  await page.getByTestId('identity-name').fill(NAME);
  await page.getByTestId('identity-birth').fill('19900231');
  await page.getByTestId('identity-phone').fill(PHONE);
  // The warning shows while typing; the birth date is what stops the save.
  await expect(page.getByTestId('identity-label-warning')).toContainText('AI에게 보입니다');
  await page.getByTestId('identity-add-btn').click();
  await expect(page.getByTestId('identity-error')).toContainText('생년월일');
  await expect(page.getByTestId('identity-profile')).toHaveCount(0);

  await page.getByTestId('identity-birth').fill('19900101');
  await page.getByTestId('identity-add-btn').click();
  await expect(page.getByTestId('identity-profile')).toHaveCount(1);
  await expect(page.getByTestId('identity-error')).toHaveCount(0);
});

test('the fill button fills the fields without a model, and leaves consents and the request to the user', async ({ context, openPanel }) => {
  await serveForm(context);
  const { page, target } = await openPanel(EASYSIGN_URL, mockSettings(llm.url));
  await addProfile(page);

  await expect(page.getByTestId('identity-chip-site')).toHaveText('easysign.anyid.go.kr');
  await page.getByTestId('identity-chip-fill').click();

  await expect(page.getByTestId('identity-chip-note')).toContainText('입력했습니다');
  await expect(target.locator('#oacx_name')).toHaveValue(NAME);
  await expect(target.locator('#oacx_birth')).toHaveValue(BIRTH);
  await expect(target.locator('#oacx_phone2')).toHaveValue('12345678');
  await expect(target.locator('ul.oacx-scroll-y > li.selected')).toContainText('네이버');
  expect(await target.locator('#privacy').isChecked()).toBe(false);
  expect(await sent(target)).toEqual([]);
  expect(llm.requests).toHaveLength(0);
});

test('with two numbers saved, the fill button uses the default profile and keeps the other one click away', async ({ context, openPanel }) => {
  await serveForm(context);
  const { page, target } = await openPanel(EASYSIGN_URL, mockSettings(llm.url));
  await addProfile(page);
  await addProfile(page, { label: '회사폰', phone: '01099998888' });

  // No default yet: the button asks which.
  await page.getByTestId('identity-chip-fill').click();
  await expect(page.getByTestId('identity-chip-profile')).toHaveCount(2);
  await expect(target.locator('#oacx_phone2')).toHaveValue('');

  await openSettings(page, 'vault');
  await page.getByTestId('identity-profile').filter({ hasText: '회사폰' }).getByTestId('identity-default').click();
  await expect(page.getByTestId('identity-default-tag')).toHaveCount(1);
  await page.getByTestId('tab-chat').click();
  await page.getByTestId('identity-chip-fill').click();

  await expect(page.getByTestId('identity-chip-note')).toContainText('회사폰');
  await expect(target.locator('#oacx_phone2')).toHaveValue('99998888');
  await expect(page.getByTestId('identity-chip-profile')).toHaveText(['내 정보']);
  await page.getByTestId('identity-chip-profile').click();
  await expect(target.locator('#oacx_phone2')).toHaveValue('12345678');

  // The AI's approval card starts on the default; the user can still switch.
  await page.getByTestId('chat-input').fill('본인인증 정보 넣어줘 scenario:identity');
  await page.getByTestId('send').click();
  await expect(page.getByTestId('identity-confirm-profile').locator('option:checked')).toHaveText('회사폰');
  await page.getByTestId('identity-confirm-deny').click();
  await expect(page.getByTestId('send')).toBeVisible({ timeout: 60_000 });
});

test('the fill button asks for the vault password right there when the vault is locked, then fills', async ({ context, openPanel }) => {
  await serveForm(context);
  const { page, target } = await openPanel(EASYSIGN_URL, mockSettings(llm.url));
  await addProfile(page);
  await openSettings(page, 'vault');
  await page.getByTestId('vault-lock-btn').click();
  await page.getByTestId('tab-chat').click();

  await page.getByTestId('identity-chip-fill').click();
  await expect(page.getByTestId('identity-chip-locked')).toContainText('잠겨');
  await expect(target.locator('#oacx_name')).toHaveValue('');

  // A wrong password says so and leaves the field there.
  await page.getByTestId('identity-chip-unlock-password').fill('wrong password');
  await page.getByTestId('identity-chip-unlock-submit').click();
  await expect(page.getByTestId('identity-chip-unlock-error')).toContainText('맞지 않습니다');
  await expect(target.locator('#oacx_name')).toHaveValue('');

  await page.getByTestId('identity-chip-unlock-password').fill('correct horse battery');
  await page.getByTestId('identity-chip-unlock-password').press('Enter');
  await expect(page.getByTestId('identity-chip-note')).toContainText('입력했습니다');
  await expect(target.locator('#oacx_name')).toHaveValue(NAME);
  await expect(page.getByTestId('identity-chip-unlock-form')).toHaveCount(0);
  expect(llm.requests).toHaveLength(0);
});

test('the AI finds the vault locked: the chat asks for its password, and the fill goes on once it is open', async ({ context, openPanel }) => {
  await serveForm(context);
  const { page, target } = await openPanel(EASYSIGN_URL, mockSettings(llm.url));
  await addProfile(page);
  await openSettings(page, 'vault');
  await page.getByTestId('vault-lock-btn').click();
  await page.getByTestId('tab-chat').click();

  await page.getByTestId('chat-input').fill('본인인증 정보 넣어줘 scenario:identity');
  await page.getByTestId('send').click();
  await expect(page.getByTestId('vault-unlock-bar')).toContainText('잠겨');
  await page.getByTestId('vault-unlock-password').fill('correct horse battery');
  await page.getByTestId('vault-unlock-submit').click();
  await expect(page.getByTestId('vault-unlock-bar')).toHaveCount(0);

  await expect(page.getByTestId('identity-confirm-bar')).toBeVisible();
  await page.getByTestId('identity-confirm-allow').click();
  await expect(target.locator('#oacx_name')).toHaveValue(NAME);
  await expect(page.getByTestId('msg-assistant').last()).toContainText('identity: Filled');
  // The password went to the vault only.
  expect(JSON.stringify(llm.requests)).not.toContain('correct horse battery');
});

test('closing the password card fills nothing and tells the AI the vault stayed locked', async ({ context, openPanel }) => {
  await serveForm(context);
  const { page, target } = await openPanel(EASYSIGN_URL, mockSettings(llm.url));
  await addProfile(page);
  await openSettings(page, 'vault');
  await page.getByTestId('vault-lock-btn').click();
  await page.getByTestId('tab-chat').click();

  await page.getByTestId('chat-input').fill('본인인증 정보 넣어줘 scenario:identity');
  await page.getByTestId('send').click();
  await page.getByTestId('vault-unlock-cancel').click();
  await expect(page.getByTestId('msg-assistant').last()).toContainText('locked');
  await expect(target.locator('#oacx_name')).toHaveValue('');
});

test('the AI fills after "allow once": fields only, and the model never sees a value', async ({ context, openPanel }) => {
  await serveForm(context);
  const { page, target } = await openPanel(EASYSIGN_URL, mockSettings(llm.url));
  await addProfile(page);

  await page.getByTestId('chat-input').fill('본인인증 정보 넣어줘 scenario:identity');
  await page.getByTestId('send').click();
  const bar = page.getByTestId('identity-confirm-bar');
  await expect(bar).toBeVisible();
  await expect(bar).toContainText(EASYSIGN_ORIGIN);
  await expect(page.getByTestId('identity-confirm-preview')).toHaveText('홍*동 · 1990**** · 010-****-5678');
  await expect(page.getByTestId('identity-confirm-always-note')).toContainText('개인정보 수집ㆍ이용 동의');
  await expect(target.locator('#oacx_name')).toHaveValue('');
  await page.getByTestId('identity-confirm-allow').click();
  await expect(page.getByTestId('send')).toBeVisible({ timeout: 60_000 });

  await expect(target.locator('#oacx_name')).toHaveValue(NAME);
  await expect(target.locator('#oacx_phone2')).toHaveValue('12345678');
  expect(await target.locator('#privacy').isChecked()).toBe(false);
  expect(await sent(target)).toEqual([]);
  await expect(page.getByTestId('msg-assistant').last()).toContainText('Filled identity profile "내 정보"');
  // Everything that went to the model, in any request: tool list, prompts, tool results, snapshots.
  const wire = JSON.stringify(llm.requests.map((r) => r.body));
  expect(wire).toContain('fill_identity');
  expect(wire).toContain('내 정보');
  for (const v of VALUES) expect(wire).not.toContain(v);
  await expect(page.getByTestId('messages')).not.toContainText(NAME);
});

test('the AI fills nothing when the user denies', async ({ context, openPanel }) => {
  await serveForm(context);
  const { page, target } = await openPanel(EASYSIGN_URL, mockSettings(llm.url));
  await addProfile(page);

  await page.getByTestId('chat-input').fill('본인인증 정보 넣어줘 scenario:identity');
  await page.getByTestId('send').click();
  await page.getByTestId('identity-confirm-deny').click();
  await expect(page.getByTestId('send')).toBeVisible({ timeout: 60_000 });

  await expect(target.locator('#oacx_name')).toHaveValue('');
  await expect(target.locator('#oacx_birth')).toHaveValue('');
  expect(await sent(target)).toEqual([]);
});

test('"always allow" fills, ticks the required consents and requests; next time it does not ask, and it can be revoked', async ({ context, openPanel }) => {
  await serveForm(context);
  const { page, target } = await openPanel(EASYSIGN_URL, mockSettings(llm.url));
  await addProfile(page);

  await page.getByTestId('chat-input').fill('본인인증 해줘 scenario:identity');
  await page.getByTestId('send').click();
  await page.getByTestId('identity-confirm-allow-always').click();
  await expect(page.getByTestId('send')).toBeVisible({ timeout: 60_000 });

  expect(await sent(target)).toEqual([{ provider: '네이버', name: NAME, birth: BIRTH, telecom: '', phone: PHONE, agreed: ['privacy', 'policy3', 'policy4'] }]);
  expect(await target.locator('#totalAgree').isChecked()).toBe(false);
  await expect(page.getByTestId('msg-assistant').last()).toContainText('approve on their phone');

  // A second visit within a minute: no question, filled and agreed, but no second push to the phone.
  await target.reload();
  await ask(page, '한 번 더 scenario:identity');
  await expect(page.getByTestId('identity-confirm-bar')).toHaveCount(0);
  await expect(target.locator('#oacx_name')).toHaveValue(NAME);
  expect(await target.locator('#policy4').isChecked()).toBe(true);
  expect(await sent(target)).toEqual([]);
  await expect(page.getByTestId('msg-assistant').last()).toContainText('not pressed');
  const wire = JSON.stringify(llm.requests.map((r) => r.body));
  for (const v of VALUES) expect(wire).not.toContain(v);

  // Revoked in settings: the question comes back.
  await openSettings(page, 'vault');
  await expect(page.getByTestId('identity-grant')).toContainText(EASYSIGN_ORIGIN);
  await page.getByTestId('identity-revoke').click();
  await expect(page.getByTestId('identity-grant')).toHaveCount(0);
  await page.getByTestId('tab-chat').click();
  await target.reload();
  await page.getByTestId('chat-input').fill('다시 scenario:identity');
  await page.getByTestId('send').click();
  await expect(page.getByTestId('identity-confirm-bar')).toBeVisible();
  await page.getByTestId('identity-confirm-deny').click();
  await expect(page.getByTestId('send')).toBeVisible({ timeout: 60_000 });
});

test('a consent the adapter does not know: "always allow" is not offered, nothing is ticked or sent, and no approval is stored', async ({ context, openPanel }) => {
  await serveForm(context, { extraConsent: true });
  const { page, target } = await openPanel(EASYSIGN_URL, mockSettings(llm.url));
  await addProfile(page);

  await page.getByTestId('chat-input').fill('본인인증 해줘 scenario:identity');
  await page.getByTestId('send').click();
  await expect(page.getByTestId('identity-confirm-always-note')).toContainText('직접');
  await expect(page.getByTestId('identity-confirm-allow-always')).toHaveCount(0);
  await page.getByTestId('identity-confirm-allow').click();
  await expect(page.getByTestId('send')).toBeVisible({ timeout: 60_000 });

  await expect(target.locator('#oacx_name')).toHaveValue(NAME);
  expect(await target.locator('#privacy').isChecked()).toBe(false);
  expect(await target.locator('#policy9').isChecked()).toBe(false);
  expect(await sent(target)).toEqual([]);
  await openSettings(page, 'vault');
  await expect(page.getByTestId('identity-profile')).toBeVisible();
  await expect(page.getByTestId('identity-grant')).toHaveCount(0);
});

test('a site that is not a government one: the AI is refused, and the button fills only after the user confirms the address', async ({ context, openPanel }) => {
  const fake = 'https://easysign.anyid.go.kr.login-check.test';
  await context.route(`${fake}/**`, (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: easysignPage() }));
  await serveForm(context);
  const { page, target } = await openPanel(`${fake}/esign/`, mockSettings(llm.url));
  await addProfile(page);

  await ask(page, '본인인증 정보 넣어줘 scenario:identity');

  await expect(page.getByTestId('identity-confirm-bar')).toHaveCount(0);
  await expect(target.locator('#oacx_name')).toHaveValue('');
  await expect(page.getByTestId('msg-assistant').last()).toContainText('No supported identity-verification form');

  // The button: no one-click fill here, the address first.
  await expect(page.getByTestId('identity-chip-fill')).toHaveCount(0);
  await page.getByTestId('identity-chip-unverified').click();
  await expect(page.getByTestId('identity-chip-warning')).toContainText(fake);
  await expect(target.locator('#oacx_name')).toHaveValue('');

  await page.getByTestId('identity-chip-cancel').click();
  await expect(page.getByTestId('identity-chip-warning')).toHaveCount(0);
  await expect(target.locator('#oacx_name')).toHaveValue('');

  await page.getByTestId('identity-chip-unverified').click();
  await page.getByTestId('identity-chip-fill').click();
  await expect(page.getByTestId('identity-chip-note')).toContainText('입력했습니다');
  await expect(target.locator('#oacx_name')).toHaveValue(NAME);
  expect(await target.locator('#privacy').isChecked()).toBe(false);
  expect(await sent(target)).toEqual([]);
  // Filled by the user's own click: no approval for the site is kept.
  await openSettings(page, 'vault');
  await expect(page.getByTestId('identity-grant')).toHaveCount(0);
});

test('the form inside a frame of another site is found and filled', async ({ context, openPanel }) => {
  await serveForm(context);
  const host = 'https://portal.example.test';
  await context.route(`${host}/**`, (route) =>
    route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html><title>Portal</title><h1>민원 포털</h1><iframe src="${EASYSIGN_URL}" style="width:900px;height:700px"></iframe>` }),
  );
  const { page, target } = await openPanel(`${host}/`, mockSettings(llm.url));
  await addProfile(page);

  await page.getByTestId('identity-chip-fill').click();

  const frame = target.frameLocator('iframe');
  await expect(frame.locator('#oacx_name')).toHaveValue(NAME);
  await expect(frame.locator('#oacx_phone2')).toHaveValue('12345678');

  // The AI path: the card names the page around the form and does not offer "always".
  await target.reload();
  await page.getByTestId('chat-input').fill('본인인증 해줘 scenario:identity');
  await page.getByTestId('send').click();
  await expect(page.getByTestId('identity-confirm-embedded')).toContainText(host);
  await expect(page.getByTestId('identity-confirm-allow-always')).toHaveCount(0);
  await page.getByTestId('identity-confirm-allow').click();
  await expect(page.getByTestId('send')).toBeVisible({ timeout: 60_000 });
  await expect(frame.locator('#oacx_name')).toHaveValue(NAME);
  expect(await frame.locator('#privacy').isChecked()).toBe(false);
});

test('a site that frames its own form (as 홈택스 does) is not treated as another page', async ({ context, openPanel }) => {
  await context.route(`${EASYSIGN_ORIGIN}/**`, (route) =>
    route.request().url().includes('/portal')
      ? route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html><title>Portal</title><h1>로그인</h1><iframe src="${EASYSIGN_URL}" style="width:900px;height:700px"></iframe>` })
      : route.fulfill({ contentType: 'text/html; charset=utf-8', body: easysignPage() }),
  );
  const { page, target } = await openPanel(`${EASYSIGN_ORIGIN}/portal`, mockSettings(llm.url));
  await addProfile(page);

  await page.getByTestId('chat-input').fill('본인인증 해줘 scenario:identity');
  await page.getByTestId('send').click();

  await expect(page.getByTestId('identity-confirm-bar')).toBeVisible();
  await expect(page.getByTestId('identity-confirm-embedded')).toHaveCount(0);
  await expect(page.getByTestId('identity-confirm-allow-always')).toBeVisible();
  await page.getByTestId('identity-confirm-allow').click();
  await expect(page.getByTestId('send')).toBeVisible({ timeout: 60_000 });
  await expect(target.frameLocator('iframe').locator('#oacx_name')).toHaveValue(NAME);
});

test('the button says which site it fills when the form is in another tab, and fills that tab only', async ({ context, openPanel }) => {
  await serveForm(context);
  const plain = 'https://plain.example.test';
  await context.route(`${plain}/**`, (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>Plain</title><input id="oacx_name_like" name="name">' }));
  const { page, target: viewed } = await openPanel(`${plain}/`, mockSettings(llm.url));
  await addProfile(page);
  const formTab = await context.newPage();
  await formTab.goto(EASYSIGN_URL);

  await expect(page.getByTestId('identity-chip-site')).toContainText('easysign.anyid.go.kr');
  await expect(page.getByTestId('identity-chip-site')).toContainText('다른 탭');
  await page.getByTestId('identity-chip-fill').click();

  await expect(page.getByTestId('identity-chip-note')).toContainText('입력했습니다');
  await expect(formTab.locator('#oacx_name')).toHaveValue(NAME);
  await expect(viewed.locator('#oacx_name_like')).toHaveValue('');
});

test('a verification popup window behind the browser comes to the front once it is filled', async ({ context, openPanel }) => {
  await serveForm(context);
  await context.route('https://plain.example.test/**', (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>Plain</title><p>start</p>' }));
  const { page, target } = await openPanel('https://plain.example.test/', mockSettings(llm.url));
  await addProfile(page);
  // The site opens the form as its own popup window, as 간편인증 does.
  const popupOpened = context.waitForEvent('page');
  await target.evaluate((url) => void window.open(url, 'auth', 'popup,width=480,height=640'), EASYSIGN_URL);
  const popup = await popupOpened;
  await popup.waitForLoadState();
  const popupWindowId = await page.evaluate(async () => {
    const tab = (await chrome.tabs.query({})).find((x) => x.url?.startsWith('https://easysign.anyid.go.kr'));
    const win = await chrome.windows.get(tab!.windowId);
    return win.type === 'popup' ? win.id : -1;
  });
  expect(popupWindowId).toBeGreaterThan(0);
  // Headless windows never lose focus, so what the panel asks Chrome to do is recorded instead.
  await page.evaluate(() => {
    const w = window as unknown as { __raised: unknown[] };
    w.__raised = [];
    const update = chrome.windows.update.bind(chrome.windows);
    chrome.windows.update = ((id: number, info: chrome.windows.UpdateInfo) => {
      w.__raised.push([id, info]);
      return update(id, info);
    }) as typeof chrome.windows.update;
  });

  await expect(page.getByTestId('identity-chip-show')).toBeVisible();
  await page.getByTestId('identity-chip-fill').click();
  await expect(page.getByTestId('identity-chip-note')).toContainText('입력했습니다');
  await expect(popup.locator('#oacx_name')).toHaveValue(NAME);
  expect(await page.evaluate(() => (window as unknown as { __raised: unknown[] }).__raised)).toEqual([[popupWindowId, { focused: true }]]);
});
