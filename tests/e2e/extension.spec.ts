import { join } from 'node:path';
import { ask, expect, mockSettings, test } from './fixtures';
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
test.beforeEach(() => {
  llm.requests.length = 0;
});

test('agent fills a form (type, select, checkbox, click) on the real page', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/', mockSettings(llm.url));
  await expect(page.getByTestId('target')).toContainText('Test Shop Login');

  await ask(page, '로그인 해줘 scenario:login');

  await expect(page.getByTestId('msg-assistant').last()).toHaveText('로그인 완료: 성공');
  await expect(target.locator('#result')).toHaveText('Welcome test@example.com');
  expect(await target.locator('#country').inputValue()).toBe('kr');
  expect(await target.locator('#remember').isChecked()).toBe(true);
  await expect(page.getByTestId('msg-tool')).toHaveCount(5);
  await expect(page.locator('[data-testid=msg-tool][data-status=ok]')).toHaveCount(5);

  // The model got tools and a page snapshot with labeled elements.
  const first = llm.requests[0].body;
  expect(first.tools.map((t: any) => t.function.name)).toEqual(
    expect.arrayContaining(['get_page', 'click', 'type', 'select_option', 'press_key', 'scroll', 'navigate']),
  );
  const userMsg = first.messages.find((m: any) => m.role === 'user').content as string;
  expect(userMsg).toMatch(/\[\d+\] textbox\(email\) "Email"/);
  expect(userMsg).toMatch(/\[\d+\] textbox\(password\) "Password"/);
  expect(userMsg).toMatch(/\[\d+\] button "Log in"/);
  expect(userMsg).toContain('off-screen');
  // The extension strips the Origin header on its own requests.
  expect(llm.requests[0].headers.origin).toBeUndefined();
  // Older snapshots are pruned from later requests.
  const last = llm.requests[llm.requests.length - 1].body.messages;
  const fullSnapshots = last.filter((m: any) => typeof m.content === 'string' && m.content.includes('Interactive elements'));
  expect(fullSnapshots).toHaveLength(1);
});

test('network log records the request triggered by the click, with bodies', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await ask(page, '로그인 해줘 scenario:login');
  await page.getByTestId('tab-network').click();
  const row = page.getByTestId('net-row').filter({ hasText: '/api/login' });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('POST');
  await expect(row).toContainText('200');
  await expect(row).toContainText('클릭');
  await row.click();
  await expect(page.getByTestId('net-request')).toContainText('"email": "test@example.com"');
  await page.getByRole('button', { name: '응답' }).click();
  await expect(page.getByTestId('net-response')).toContainText('welcome test@example.com');
  await expect(page.getByTestId('net-response')).toContainText(/set-cookie: session=abc123/i);

  // HAR export
  const download = page.waitForEvent('download');
  await page.getByTestId('net-export').click();
  const file = await (await download).path();
  const har = JSON.parse(await (await import('node:fs/promises')).readFile(file, 'utf8'));
  const entry = har.log.entries.find((e: any) => e.request.url.endsWith('/api/login'));
  expect(entry.request.postData.text).toContain('test@example.com');
  expect(entry._browserPilotAction).toContain('클릭');
});

test('off-screen elements are scrolled into view and clicked', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/', mockSettings(llm.url));
  await ask(page, 'scenario:far');
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('far ok');
  await expect(target.locator('#result')).toHaveText('Far button clicked');
});

test('navigate + type with Enter (trusted key events)', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/', mockSettings(llm.url));
  await ask(page, `scenario:search site=${site.url}`);
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('search ok');
  await expect(target.locator('#out')).toHaveText('macbook A, macbook B');
});

test('typing into a time field: wrong text is reported, right format works; late-rendered results are seen', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/spa.html', mockSettings(llm.url));
  await ask(page, 'scenario:spa');
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('spa ok');
  await expect(page.locator('[data-testid=msg-tool][data-status=error]')).toHaveCount(1);
  expect(await target.locator('#time').inputValue()).toBe('18:30');
  expect(await target.locator('#notes').inputValue()).toBe('문 앞에 두세요');
  // The request comes after the page snapshot, with a language hint.
  const userMsg = llm.requests[0].body.messages.find((m: any) => m.role === 'user').content as string;
  expect(userMsg.indexOf('User request:')).toBeGreaterThan(userMsg.indexOf('</page_snapshot>'));
});

test('invalid ref returns an error the model can recover from', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await ask(page, 'scenario:bad-ref');
  await expect(page.locator('[data-testid=msg-tool][data-status=error]')).toHaveCount(1);
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('recovered');
});

test('connected folder: model lists and reads a file; node_modules is skipped', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await page.getByTestId('tab-files').click();
  await page.getByTestId('folder-input').setInputFiles(join(import.meta.dirname, 'fixtures/folder'));
  await expect(page.getByTestId('folder-card')).toHaveCount(1);
  await page.getByTestId('folder-card').getByRole('button', { name: /folder/ }).click();
  await expect(page.getByTestId('folder-card')).toContainText('hello.txt');
  await expect(page.getByTestId('folder-card')).not.toContainText('node_modules');

  await page.getByTestId('tab-chat').click();
  await ask(page, '내 노트에서 코드 찾아줘 scenario:file');
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('코드는 PINEAPPLE-42');
  const tools = llm.requests[0].body.tools.map((t: any) => t.function.name);
  expect(tools).toEqual(expect.arrayContaining(['list_files', 'read_file']));
});

test('file attachment is sent with the message', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await page.getByTestId('attach-input').setInputFiles(join(import.meta.dirname, 'fixtures/folder/notes/hello.txt'));
  await expect(page.locator('.chip')).toContainText('hello.txt');
  await ask(page, '첨부 확인');
  const userMsg = llm.requests[0].body.messages.find((m: any) => m.role === 'user').content;
  expect(userMsg).toContain('<file name="hello.txt">');
  expect(userMsg).toContain('PINEAPPLE-42');
});

test('settings: add an OpenAI-compatible server, load models, test connection', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/');
  await expect(page.getByText('먼저 LLM을 연결하세요.')).toBeVisible();
  await page.getByTestId('tab-settings').click();
  await page.getByTestId('add-preset').selectOption('custom');
  await page.getByTestId('base-url').fill(llm.url);
  await page.getByTestId('api-key').fill('sk-test-123');
  await page.getByTestId('load-models').click();
  await expect(page.getByTestId('provider-status')).toContainText('모델 2개');
  await expect(page.getByTestId('model')).toHaveValue('mock-model');
  await page.getByTestId('test-conn').click();
  await expect(page.getByTestId('provider-status')).toContainText('연결 성공');
  expect(llm.requests[0].headers.authorization).toBe('Bearer sk-test-123');
  await page.getByTestId('save-provider').click();
  await expect(page.getByTestId('provider-card')).toHaveCount(1);
  await page.getByTestId('tab-chat').click();
  await expect(page.getByTestId('model-select')).toContainText('mock-model');
});

test('settings: auto-detects local Ollama through the extension (Origin rule works)', async ({ openPanel }) => {
  const up = await fetch('http://localhost:11434/api/tags').then((r) => r.ok).catch(() => false);
  test.skip(!up, 'Ollama is not running');
  const { page } = await openPanel(site.url + '/');
  await page.getByTestId('tab-settings').click();
  await page.getByTestId('detect').click();
  await expect(page.getByTestId('detected')).toContainText('Ollama', { timeout: 10_000 });
  await expect(page.getByTestId('detected')).not.toContainText('찾지 못했습니다');
});

test('a link with target=_blank opens in the agent tab, not a new tab', async ({ context, openPanel }) => {
  const { page, target } = await openPanel(site.url + '/', mockSettings(llm.url));
  const pagesBefore = context.pages().length;
  await ask(page, 'scenario:newtab');
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('newtab ok');
  expect(target.url()).toBe(site.url + '/page2.html');
  expect(context.pages()).toHaveLength(pagesBefore);
});

test('page dialogs during a run are answered: alert OK, confirm Cancel unless accept_dialog', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/', mockSettings(llm.url));
  // Keep Playwright from answering the dialogs itself; the extension must do it.
  const seen: string[] = [];
  target.on('dialog', (d) => void seen.push(`${d.type()}: ${d.message()}`));
  await ask(page, 'scenario:dialog');
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('dialog ok');
  await expect(target.locator('#result')).toHaveText('Deleted');
  await expect(page.getByTestId('msg-tool').last()).toContainText('확인창 OK');
  expect(seen).toEqual(['alert: Draft saved!', 'confirm: Delete everything?', 'confirm: Delete everything?']);
});

test('picked tab: the AI only sees and acts on that tab while another tab is active', async ({ context, extensionId }) => {
  const shop = await context.newPage();
  await shop.goto(site.url + '/');
  const other = await context.newPage();
  await other.goto(site.url + '/page2.html');

  // Panel in its own window, following the active tab (no ?tabId).
  const opener = await context.newPage();
  await opener.goto(`chrome-extension://${extensionId}/sidepanel.html?helper=1`);
  await opener.evaluate((s) => chrome.storage.local.set({ settings: s }), mockSettings(llm.url));
  const ids = await opener.evaluate(async ([a, b]) => {
    const tabs = await chrome.tabs.query({});
    return { shop: tabs.find((t) => t.url === a)!.id!, other: tabs.find((t) => t.url === b)!.id! };
  }, [shop.url(), other.url()]);
  const panelPromise = context.waitForEvent('page', (p) => p.url().endsWith('/sidepanel.html'));
  await opener.evaluate((u) => chrome.windows.create({ url: u, width: 420, height: 800 }), `chrome-extension://${extensionId}/sidepanel.html`);
  const panel = await panelPromise;
  await opener.close();

  // The list offers the web pages, not the extension's own pages.
  const select = panel.getByTestId('target-select');
  await expect(select.locator('option', { hasText: 'Test Shop Login' })).toHaveCount(1);
  await expect(select.locator('option', { hasText: 'Browser Pilot' })).toHaveCount(0);
  await select.selectOption(String(ids.shop));
  await expect(panel.getByTestId('target')).toContainText('📌');
  await expect(panel.getByTestId('target')).toContainText('Test Shop Login');
  await expect(panel.getByTestId('target-note')).toContainText('이 탭만');

  // The user switches to another tab; the AI stays on the picked one.
  await panel.evaluate((id) => chrome.tabs.update(id, { active: true }), ids.other);
  await panel.waitForTimeout(300);
  await expect(panel.getByTestId('target')).toContainText('Test Shop Login');
  await ask(panel, '로그인 해줘 scenario:login');
  await expect(panel.getByTestId('msg-assistant').last()).toHaveText('로그인 완료: 성공');
  await expect(shop.locator('#result')).toHaveText('Welcome test@example.com');
  expect(other.url()).toBe(site.url + '/page2.html');
  const sent = llm.requests[0].body.messages.find((m: any) => m.role === 'user').content as string;
  expect(sent).toContain('Title: Test Shop Login');

  // Closing the picked tab falls back to following, with a notice.
  await shop.close();
  await expect(panel.getByTestId('target-note')).toContainText('닫혀서');
  await expect(select).toHaveValue('follow');
});

test('uncontrollable tab shows a warning instead of crashing', async ({ context, extensionId }) => {
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  const tabId = await panel.evaluate(async () => (await chrome.tabs.create({ url: 'chrome://version', active: false })).id);
  await panel.evaluate((s) => chrome.storage.local.set({ settings: s }), mockSettings(llm.url));
  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html?tabId=${tabId}`);
  await expect(panel.getByTestId('target')).toContainText('제어 불가');
  await ask(panel, 'hello');
  const userMsg = llm.requests[0].body.messages.find((m: any) => m.role === 'user').content;
  expect(userMsg).toContain('cannot be controlled');
  await expect(panel.getByTestId('msg-assistant').last()).toHaveText('OK');
});
