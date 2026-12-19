import { join } from 'node:path';
import { openAutomation, ask, expect, mockSettings, openSettings, test } from './fixtures';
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
  // Typing and ticking boxes send only the changed lines; the login click changes the text, so it sends the page again.
  const toolMsgs = llm.requests.at(-1)!.body.messages.filter((m: any) => m.role === 'tool').map((m: any) => String(m.content));
  expect(toolMsgs.filter((c: string) => c.includes('<page_changes>')).length).toBeGreaterThanOrEqual(2);
  expect(toolMsgs.at(-1)).toContain('<page_snapshot>');
  expect(toolMsgs.at(-1)).toContain('Welcome test@example.com');
  // Local servers get an output cap so a runaway thinking model cannot stall a run.
  expect(llm.requests[0].body.max_tokens).toBe(8192);
  await expect(page.locator('[data-testid=msg-tool][data-status=ok]')).toHaveCount(5);

  // What the model did is exportable as a Playwright test that needs no model.
  const download = page.waitForEvent('download');
  await page.getByTestId('chat-more-btn').click();
  await page.getByTestId('export-playwright').click();
  const spec = await (await import('node:fs/promises')).readFile((await (await download).path())!, 'utf8');
  expect(spec).toContain(`test("1. 로그인 해줘 scenario:login", async ({ page }) => {`);
  expect(spec).toContain(`await page.goto("${site.url}/");`);
  expect(spec).toContain('await page.getByRole("textbox", { name: "Email", exact: true }).fill("test@example.com");');
  // The option that was chosen, not the words the model used to find it ("Kor").
  expect(spec).toContain('await page.getByRole("combobox", { name: "Country", exact: true }).selectOption({ value: "kr" }); // Korea');
  expect(spec).toContain('await page.getByRole("checkbox", { name: "Remember me", exact: true }).click();');
  expect(spec).toContain('await page.getByRole("button", { name: "Log in", exact: true }).click();');
  // The password typed into the password field is not recorded anywhere the user can export.
  expect(spec).not.toContain('hunter2');
  expect(spec).toContain('fill(process.env.BP_SECRET ?? \'\')');
  await expect(page.getByTestId('messages')).not.toContainText('hunter2');

  // And it really replays: same page, no extension, no model (the password comes from BP_SECRET).
  const fs = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { execFile } = await import('node:child_process');
  // Inside the project, so the spec finds @playwright/test.
  await fs.mkdir(join(import.meta.dirname, '../../test-results'), { recursive: true });
  const dir = await fs.mkdtemp(join(import.meta.dirname, '../../test-results/replay-'));
  await fs.writeFile(join(dir, 'login.spec.ts'), spec.replace('// TODO: expect(…)', `await expect(page.locator('#result')).toHaveText('Welcome test@example.com');`));
  const run = await new Promise<{ code: number; out: string }>((resolve) =>
    execFile(
      'npx',
      ['playwright', 'test', '--config', join(import.meta.dirname, 'replay.config.ts'), '--output', join(dir, 'out')],
      { env: { ...process.env, REPLAY_DIR: dir, BP_SECRET: 'hunter2' }, cwd: join(import.meta.dirname, '../..') },
      (err, stdout, stderr) => resolve({ code: err ? 1 : 0, out: stdout + stderr }),
    ),
  );
  expect(run.out).toContain('1 passed');
  expect(run.code).toBe(0);

  // The model got tools and a page snapshot with labeled elements.
  const first = llm.requests[0].body;
  expect(first.tools.map((t: any) => t.function.name)).toEqual(
    expect.arrayContaining(['get_page', 'click', 'type', 'select_option', 'press_key', 'scroll', 'navigate']),
  );
  const userMsg = first.messages.find((m: any) => m.role === 'user').content as string;
  expect(userMsg).toMatch(/\[\d+\] textbox\(email\) "Email"/);
  // A label that wraps its <select> names it "Country", not "Country Choose… Korea United States".
  expect(userMsg).toMatch(/\[\d+\] combobox "Country"/);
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

test('a long request is planned and done step by step, each step in a fresh conversation', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/', mockSettings(llm.url));
  await ask(page, 'scenario:split 다음을 해줘\n1. 이메일 칸에 test@example.com 입력\n2. 비밀번호 hunter2 입력하고 로그인');

  await expect(page.getByTestId('plan')).toContainText('2단계로 나눠서');
  await expect(page.locator('[data-testid=plan-step][data-status=done]')).toHaveCount(2);
  await expect(page.getByTestId('plan-step').first()).toContainText('이메일 입력 완료');
  // One answer at the end; the steps' own closing replies are notes in the plan.
  await expect(page.getByTestId('msg-assistant')).toHaveCount(1);
  await expect(page.getByTestId('msg-assistant')).toHaveText('나눠서 로그인까지 마쳤습니다.');
  await expect(target.locator('#result')).toHaveText('Welcome test@example.com');
  await expect(page.locator('[data-testid=msg-tool][data-status=ok]')).toHaveCount(3);
  // planner, step 1 (2 calls), step 2 (3 calls), final answer
  expect(llm.requests).toHaveLength(7);
  expect(llm.requests[0].body.tools ?? []).toEqual([]);
  // Step 2 began with nothing but the system prompt and its own turn (with a fresh page).
  const step2 = llm.requests[3].body.messages;
  expect(step2.map((m: any) => m.role)).toEqual(['system', 'user']);
  expect(step2[1].content).toContain('Do step 2 now');
  expect(step2[1].content).toContain('Interactive elements');

  // The chat keeps the outcome, so a follow-up knows what happened, without the steps' traffic.
  await ask(page, '방금 뭐 했어?');
  const follow = llm.requests.at(-1)!.body.messages;
  expect(follow.map((m: any) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
  expect(follow[1].content).toContain('(Done in steps:\n1. [done] 이메일 칸에 test@example.com 입력');
  expect(follow[2].content).toBe('나눠서 로그인까지 마쳤습니다.');
});

test('with step-by-step off in Settings, a long request runs as one task', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', { ...mockSettings(llm.url), splitTasks: false });
  await ask(page, '1. 이메일 입력\n2. 비밀번호 입력\n3. 로그인');
  await expect(page.getByTestId('msg-assistant')).toHaveText('OK');
  await expect(page.getByTestId('plan')).toHaveCount(0);
  expect(llm.requests).toHaveLength(1);
  expect(llm.requests[0].body.tools.length).toBeGreaterThan(3);
  await openSettings(page, 'agent');
  await expect(page.getByTestId('split-tasks')).not.toBeChecked();
});

test('network log records the request triggered by the click, with bodies', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await ask(page, '로그인 해줘 scenario:login');
  await page.getByTestId('tab-network').click();
  const row = page.getByTestId('net-row').filter({ hasText: '/api/login' });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('POST');
  await expect(row).toContainText('200');
  // The request sits under the AI action that caused it; the grouping can be switched off.
  await expect(page.getByTestId('net-action').filter({ hasText: '클릭' })).toHaveCount(1);
  await page.getByTestId('net-more').click();
  await page.getByTestId('net-grouped').uncheck();
  await expect(page.getByTestId('net-action')).toHaveCount(0);
  await expect(row).toHaveCount(1);
  await page.getByTestId('net-grouped').check();
  await page.getByTestId('net-more').click();

  await row.click();
  await expect(row.getByTestId('net-kind')).toHaveText(/Fetch|XHR/);
  await expect(page.getByTestId('net-origin')).toBeVisible();
  await page.getByTestId('net-origin').locator('summary').click();
  await expect(page.getByTestId('net-origin').locator('li').first()).toBeVisible();
  await expect(page.getByTestId('net-request')).toContainText('"email": "test@example.com"');
  await page.getByTestId('net-detail').getByRole('button', { name: '응답', exact: true }).click();
  // The screen shows everything as it arrived.
  await expect(page.getByTestId('net-response')).toContainText('welcome test@example.com');
  await expect(page.getByTestId('net-response')).toContainText(/set-cookie: session=abc123/i);

  // Copying every request shown: secrets are hidden unless the switch is turned off.
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
  await page.getByTestId('net-copy').click();
  await expect(page.getByTestId('net-mask')).toBeChecked();
  await page.getByTestId('net-copy-all').click();
  await page.getByTestId('net-copy-raw').click();
  await expect(page.getByTestId('net-copy-note')).toContainText('복사했습니다');
  const masked = await clipboard();
  expect(masked).toContain('/api/login');
  expect(masked).toContain('test@example.com');
  expect(masked).not.toContain('session=abc123');
  expect(masked).toMatch(/set-cookie: \(redacted/i);
  await page.getByTestId('net-copy-selected').click();
  await page.getByTestId('net-copy-curl').click();
  await expect(page.getByTestId('net-copy-note')).toContainText('요청 1개');
  expect(await clipboard()).toMatch(/^curl '.*\/api\/login'/);
  await page.getByTestId('net-mask').uncheck();
  await page.getByTestId('net-copy-raw').click();
  await expect.poll(clipboard).toContain('session=abc123');
  await page.getByTestId('net-mask').check();
  // The filter and the selected request are still there after a look at the console.
  await page.getByTestId('net-filter').fill('login');
  await page.getByTestId('devtools-console').click();
  await page.getByTestId('devtools-network').click();
  await expect(page.getByTestId('net-filter')).toHaveValue('login');
  await expect(page.getByTestId('net-detail')).toBeVisible();

  // HAR file of the same rows, masked the same way.
  const download = page.waitForEvent('download');
  await page.getByTestId('net-export').click();
  const file = await (await download).path();
  const har = JSON.parse(await (await import('node:fs/promises')).readFile(file, 'utf8'));
  const entry = har.log.entries.find((e: any) => e.request.url.endsWith('/api/login'));
  expect(entry.request.postData.text).toContain('test@example.com');
  expect(entry._palinurusAction).toContain('클릭');
  expect(JSON.stringify(entry.response.headers)).not.toContain('session=abc123');
});

test('fixed headers need a scope, go on every request to that site while on, and show above the table', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/', mockSettings(llm.url));
  const host = new URL(site.url).host;
  const sent = (path: string) => site.log.filter((r) => r.path === path).at(-1)?.headers['x-pilot'];
  await page.getByTestId('tab-network').click();
  await page.getByTestId('net-more').click();
  await page.getByTestId('net-fixed-headers').click();
  await page.getByTestId('fixed-headers-name').fill('X-Pilot');
  await page.getByTestId('fixed-headers-value').fill('staging');

  // No scope, no headers: a rule for every site is never made.
  await page.getByTestId('fixed-headers-apply').click();
  await expect(page.getByTestId('fixed-headers-error')).toContainText('적용 범위');
  await page.getByTestId('fixed-headers-scope').fill('*');
  await page.getByTestId('fixed-headers-apply').click();
  await expect(page.getByTestId('fixed-headers-error')).toContainText('사이트 하나');
  await expect(page.getByTestId('fixed-headers-bar')).toHaveCount(0);

  await page.getByTestId('fixed-headers-scope').fill('');
  await page.getByTestId('fixed-headers-use-page').click();
  await expect(page.getByTestId('fixed-headers-scope')).toHaveValue(host);
  await page.getByTestId('fixed-headers-apply').click();
  await expect(page.getByTestId('fixed-headers-bar')).toContainText(`고정 헤더 켜짐 · ${host} · 1개`);

  // The page itself and what it fetches both carry the header.
  await target.reload();
  await target.evaluate(() => fetch('/api/search?q=a').then((r) => r.text()));
  expect(sent('/')).toBe('staging');
  expect(sent('/api/search')).toBe('staging');

  // The extension's own requests are left alone, even when the model lives on the scoped site.
  await page.getByTestId('fixed-headers-scope').fill(new URL(llm.url).host);
  await page.getByTestId('fixed-headers-apply').click();
  await expect(page.getByTestId('fixed-headers-bar')).toContainText(new URL(llm.url).host);
  await page.getByTestId('tab-chat').click();
  await ask(page, '안녕');
  expect(llm.requests.length).toBeGreaterThan(0);
  expect(llm.requests.every((r) => r.headers['x-pilot'] === undefined)).toBe(true);

  // The bar stays with the panel reopened, and turns the headers off.
  await page.getByTestId('tab-network').click();
  await page.getByTestId('fixed-headers-edit').click();
  await page.getByTestId('fixed-headers-scope').fill(host);
  await page.getByTestId('fixed-headers-apply').click();
  await page.reload();
  await page.getByTestId('tab-network').click();
  await expect(page.getByTestId('fixed-headers-bar')).toContainText(host);
  await page.getByTestId('fixed-headers-off').click();
  await expect(page.getByTestId('fixed-headers-bar')).toHaveCount(0);
  await target.reload();
  expect(sent('/')).toBeUndefined();
});

test('the developer tools tab is hidden on a new install and appears when switched on', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', { ...mockSettings(llm.url), showDevtools: false });
  await expect(page.getByTestId('tab-auto')).toHaveCount(0);
  await expect(page.getByTestId('tab-network')).toHaveCount(0);
  await openSettings(page, 'dev');
  await page.getByTestId('show-devtools').check();
  await expect(page.getByTestId('tab-network')).toHaveText('개발자 도구');
  await page.getByTestId('tab-network').click();
  await expect(page.getByTestId('devtools-network')).toHaveAttribute('aria-pressed', 'true');

  // Opening a site up for unmasked request details turns its note into a warning.
  await openSettings(page, 'dev');
  await expect(page.getByTestId('raw-request-warning')).not.toHaveClass(/warn/);
  await page.getByTestId('raw-request-sites').fill('staging.example.com');
  await page.getByTestId('raw-request-sites').blur();
  await expect(page.getByTestId('raw-request-warning')).toHaveClass(/warn/);
  await expect(page.getByTestId('raw-request-warning')).toContainText('클라우드 모델');
  expect(await page.evaluate(async () => (await chrome.storage.local.get('settings')).settings.rawRequestSites)).toBe('staging.example.com');

  // A public suffix names many unrelated sites: it is refused, with a message.
  await expect(page.getByTestId('raw-request-public-suffix')).toHaveCount(0);
  await page.getByTestId('raw-request-sites').fill('staging.example.com\nco.uk\ngithub.io');
  await page.getByTestId('raw-request-sites').blur();
  await expect(page.getByTestId('raw-request-public-suffix')).toContainText('co.uk, github.io');
  await expect(page.getByTestId('raw-request-public-suffix')).toContainText('공개 접미사');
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

test('JavaScript errors thrown by the page during an action are reported to the model and listed in the panel', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await ask(page, 'scenario:jserror');
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('jserror seen');
  await page.getByTestId('tab-network').click();
  // The console is its own sub-tab, with the number of messages on it.
  await expect(page.getByTestId('devtools-console')).toContainText('1');
  await page.getByTestId('devtools-console').click();
  await expect(page.getByTestId('console-row')).toContainText('TypeError');
  await expect(page.getByTestId('console-row')).toContainText('클릭');
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.getByTestId('console-copy').click();
  await expect(page.getByTestId('console-mask')).toBeChecked();
  await expect(page.getByTestId('console-copy-note')).toContainText('1줄을 복사했습니다');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/^\[error\] .*TypeError/);
});

test('hover reveals a menu; wait with until_text returns once the text shows up', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await ask(page, 'scenario:hover');
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('hover ok');
  await page.getByRole('button', { name: '새 대화' }).click();
  await ask(page, 'scenario:waittext');
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('wait ok');
  await expect(page.getByTestId('msg-tool').last()).toContainText('나올 때까지');
});

test('present_table shows a table with CSV export; the chat exports as Markdown', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await ask(page, 'scenario:table');
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('table ok');
  const table = page.getByTestId('msg-table');
  await expect(table.locator('tbody tr')).toHaveCount(2);
  await expect(table).toContainText('Hub, USB');
  const fs = await import('node:fs/promises');
  let download = page.waitForEvent('download');
  await page.getByTestId('table-csv').click();
  const csv = await fs.readFile((await (await download).path())!, 'utf8');
  expect(csv).toBe('\ufeffname,price\r\nMouse,"12,000"\r\n"Hub, USB","8,000"');
  download = page.waitForEvent('download');
  await page.getByTestId('chat-more-btn').click();
  await page.getByTestId('export-chat').click();
  const md = await fs.readFile((await (await download).path())!, 'utf8');
  expect(md).toContain('| name | price |');
  expect(md).toContain('**AI:** table ok');
  expect(md).toContain('표로 정리');
});

test('quick prompts fill the composer; a prompt handed over by the context menu is prefilled', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await expect(page.getByTestId('quick-prompt').first()).toContainText('요약');
  await page.getByTestId('quick-prompt').first().click();
  await expect(page.getByTestId('chat-input')).toHaveValue('이 페이지를 3줄로 요약해줘');
  await page.evaluate(() => chrome.storage.session.set({ pendingPrompt: '다음 내용에 대해 알려줘:\n"hello"\n\n' }));
  await expect(page.getByTestId('chat-input')).toHaveValue(/hello/);
  expect(await page.evaluate(() => chrome.storage.session.get('pendingPrompt'))).toEqual({});
  // The settings page edits the list.
  await openSettings(page, 'quick');
  await page.getByTestId('quick-prompts').fill('하나\n둘');
  await page.getByTestId('quick-prompts').blur();
  await page.getByTestId('tab-chat').click();
  await expect(page.getByTestId('quick-prompt')).toHaveCount(2);
});

test('check_links finds the broken link without leaving the page; check_accessibility reports the planted issues', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/a11y.html', { ...mockSettings(llm.url), toolGroups: { qa: true } });
  await ask(page, 'scenario:links');
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('links ok');
  expect(target.url()).toBe(site.url + '/a11y.html');
  const table = page.getByTestId('msg-table').first();
  await expect(table.locator('tbody tr')).toHaveCount(2);
  await expect(table.locator('tbody tr').first()).toContainText('404');
  await page.getByRole('button', { name: '새 대화' }).click();
  await ask(page, 'scenario:a11y');
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('a11y ok');
  await expect(page.getByTestId('msg-table').last()).toContainText('img-no-alt');
});

test('the answer renders its Markdown instead of showing the marks', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await ask(page, 'scenario:markdown');
  const msg = page.getByTestId('msg-assistant').last();
  await expect(msg.locator('h4')).toHaveText('결과 요약');
  await expect(msg.locator('strong').first()).toHaveText('로그인');
  await expect(msg.locator('em')).toHaveText('성공');
  await expect(msg.locator('code')).toHaveText('#result');
  await expect(msg.locator('li')).toHaveText(['이메일 입력', '비밀번호 입력']);
  await expect(msg.locator('td').last()).toHaveText('OK');
  await expect(msg).not.toContainText('**');
  await expect(msg).not.toContainText('##');
  await msg.screenshot({ path: test.info().outputPath('markdown.png') });
});

test('elements inside a same-origin iframe are listed, typed into and read back', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/frame.html', mockSettings(llm.url));
  await ask(page, 'scenario:iframe');
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('iframe ok');
  await expect(target.frameLocator('#inner').locator('#out')).toHaveText('macbook A, macbook B');
  expect(target.url()).toBe(site.url + '/frame.html');
  // The exported script reaches the box through its frame.
  const download = page.waitForEvent('download');
  await page.getByTestId('chat-more-btn').click();
  await page.getByTestId('export-playwright').click();
  const spec = await (await import('node:fs/promises')).readFile((await (await download).path())!, 'utf8');
  expect(spec).toContain('await page.frameLocator("iframe[id=\\"inner\\"]").getByRole("textbox", { name: "Search products", exact: true }).fill("macbook");');
});

test('invalid ref returns an error the model can recover from', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await ask(page, 'scenario:bad-ref');
  await expect(page.locator('[data-testid=msg-tool][data-status=error]')).toHaveCount(1);
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('recovered');
});

test('connected folder: model lists and reads a file; node_modules is skipped', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await openSettings(page, 'files');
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

test('settings: create a project, refuse a duplicate name, confirm before delete', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await openSettings(page, 'files');
  await expect(page.getByTestId('projects-hint')).toContainText('읽을 수 있게 되지는 않습니다');
  await page.getByTestId('project-create-input').fill('쇼핑몰');
  await page.getByTestId('project-create-submit').click();
  await expect(page.getByTestId('project-name')).toHaveText('쇼핑몰');
  await page.getByTestId('project-create-input').fill('쇼핑몰');
  await page.getByTestId('project-create-submit').click();
  await expect(page.getByTestId('project-create-error')).toContainText('같은 이름');
  await page.getByTestId('project-delete').click();
  await expect(page.getByTestId('project-delete-confirm')).toBeVisible();
  await page.getByTestId('project-delete-no').click();
  await expect(page.getByTestId('project-card')).toHaveCount(1);
});

test('upload_file puts a file from a connected folder into a file input', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/', mockSettings(llm.url));
  await openSettings(page, 'files');
  await page.getByTestId('folder-input').setInputFiles(join(import.meta.dirname, 'fixtures/folder'));
  await expect(page.getByTestId('folder-card')).toHaveCount(1);
  await page.getByTestId('tab-chat').click();
  // Every upload is asked about first, naming the file and the site that would get it; a "no" stops the run.
  const host = new URL(site.url).host;
  await page.getByTestId('chat-input').fill('scenario:upload');
  await page.getByTestId('send').click();
  await expect(page.getByTestId('confirm-bar')).toContainText(`hello.txt → ${host}`);
  await page.getByTestId('confirm-deny').click();
  await expect(page.getByTestId('send')).toBeVisible();
  await expect(target.locator('#upname')).not.toHaveText(/hello\.txt/);
  await page.getByTestId('new-chat').click();
  await page.getByTestId('chat-input').fill('scenario:upload');
  await page.getByTestId('send').click();
  await expect(page.getByTestId('confirm-bar')).toContainText(`hello.txt → ${host}`);
  await page.getByTestId('confirm-allow').click();
  await expect(page.getByTestId('send')).toBeVisible({ timeout: 80_000 });
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('upload ok');
  await expect(target.locator('#upname')).toHaveText(/^hello\.txt:\d+$/);
  const download = page.waitForEvent('download');
  await page.getByTestId('chat-more-btn').click();
  await page.getByTestId('export-playwright').click();
  const spec = await (await import('node:fs/promises')).readFile((await (await download).path())!, 'utf8');
  expect(spec).toMatch(/await page\.(?!locator\("input\[type=file\]"\)\.setInputFiles).*\.setInputFiles\("hello\.txt"\)/);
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
  await openSettings(page, 'models');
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

test('settings backup exports providers and quick prompts and imports them again', async ({ openPanel, context, extensionId }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await openSettings(page, 'backup');
  const download = page.waitForEvent('download');
  await page.getByTestId('backup-export').click();
  const path = (await (await download).path())!;
  const fs = await import('node:fs/promises');
  const data = JSON.parse(await fs.readFile(path, 'utf8'));
  expect(data.settings.providers[0].model).toBe('mock-model');
  // A fresh panel with no settings imports the file.
  const fresh = await context.newPage();
  await fresh.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  await fresh.evaluate(() => chrome.storage.local.set({ settings: { providers: [], stepLimit: 25, autoAttachPage: true, quickPrompts: ['x'], language: 'ko' } }));
  await fresh.reload();
  const savedProviders = () => fresh.evaluate(async () => (await chrome.storage.local.get('settings')).settings.providers.length);
  // Without a model the settings start on the "connect a model" card.
  await fresh.getByTestId('tab-settings').click();
  await expect(fresh.getByTestId('settings-start')).toBeVisible();
  await openSettings(fresh, 'backup');
  await fresh.getByTestId('backup-import').setInputFiles(path);
  // A new model connection changes where requests go, so it is applied only after a confirmation.
  const confirm = fresh.getByTestId('backup-security-confirm');
  await expect(confirm).toContainText('새 모델 연결 추가');
  expect(await savedProviders()).toBe(0);
  // The choice that keeps the security settings comes first; the one that changes them is last.
  await expect(confirm.locator('button').first()).toHaveAttribute('data-testid', 'backup-confirm-safe-only');
  await confirm.getByTestId('backup-confirm-apply-all').click();
  await expect(fresh.getByText(/불러왔습니다: 모델 연결 1개/)).toBeVisible();
  await openSettings(fresh, 'models');
  await expect(fresh.getByTestId('provider-card')).toHaveCount(1);
  await openSettings(fresh, 'quick');
  await expect(fresh.getByTestId('quick-prompts')).toHaveValue(/요약/);
  await openSettings(fresh, 'backup');

  // A backup with fields of the wrong type keeps the current values for those and the panel keeps working.
  const bad = path + '.bad.json';
  await fs.writeFile(bad, JSON.stringify({ ...data, settings: { ...data.settings, quickPrompts: 'oops', stepLimit: 'many', web: 1 }, automation: { text: 42 } }));
  await fresh.getByTestId('backup-import').setInputFiles(bad);
  await expect(fresh.getByText(/불러왔습니다: 모델 연결 1개$/)).toBeVisible();
  await fresh.reload();
  await expect(fresh.getByTestId('tab-chat')).toBeVisible();
  await openSettings(fresh, 'quick');
  await expect(fresh.getByTestId('quick-prompts')).toHaveValue(/요약/);
  await openAutomation(fresh);
  await expect(fresh.getByTestId('auto-cases')).toBeVisible();
});

test('settings: auto-detects local Ollama through the extension (Origin rule works)', async ({ openPanel }) => {
  const up = await fetch('http://localhost:11434/api/tags').then((r) => r.ok).catch(() => false);
  test.skip(!up, 'Ollama is not running');
  const { page } = await openPanel(site.url + '/');
  await openSettings(page, 'models');
  await page.getByTestId('detect').click();
  await expect(page.getByTestId('detected')).toContainText('Ollama', { timeout: 10_000 });
  await expect(page.getByTestId('detected')).not.toContainText('찾지 못했습니다');
});

test('a link with target=_blank opens a background tab that joins the chat, and the AI can switch to it', async ({ context, openPanel }) => {
  const { page, target } = await openPanel(site.url + '/', mockSettings(llm.url));
  const pagesBefore = context.pages().length;
  await ask(page, 'scenario:newtab');
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('newtab ok');
  expect(target.url()).toBe(site.url + '/');
  expect(context.pages()).toHaveLength(pagesBefore + 1);
  // The new tab stays behind the tab the user was looking at.
  const opened = await page.evaluate(async (url) => (await chrome.tabs.query({ url })).map((t) => t.active), site.url + '/page2.html');
  expect(opened).toEqual([false]);
});

test('page dialogs during a run are answered: alert OK, confirm Cancel unless accept_dialog', async ({ openPanel }) => {
  // "Delete everything" would otherwise wait for the user's Allow (covered by its own test below).
  const { page, target } = await openPanel(site.url + '/', { ...mockSettings(llm.url), confirmRisky: false });
  // Keep Playwright from answering the dialogs itself; the extension must do it.
  const seen: string[] = [];
  target.on('dialog', (d) => void seen.push(`${d.type()}: ${d.message()}`));
  await ask(page, 'scenario:dialog');
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('dialog ok');
  await expect(target.locator('#result')).toHaveText('Deleted');
  await expect(page.getByTestId('msg-tool').last()).toContainText('확인창 OK');
  expect(seen).toEqual(['alert: Draft saved!', 'confirm: Delete everything?', 'confirm: Delete everything?']);
});

/** A panel page that follows the active tab, opened as a tab of the same window as the site tabs. */
async function followingPanel(context: import('@playwright/test').BrowserContext, extensionId: string, urls: string[]) {
  const pages = [];
  for (const u of urls) {
    const p = await context.newPage();
    await p.goto(u);
    pages.push(p);
  }
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  await panel.evaluate((s) => chrome.storage.local.set({ settings: s }), mockSettings(llm.url));
  await panel.reload();
  await panel.setViewportSize({ width: 420, height: 800 });
  const ids: number[] = await panel.evaluate(async (us) => {
    const tabs = await chrome.tabs.query({ currentWindow: true });
    return us.map((u) => tabs.find((t) => t.url === u)!.id!);
  }, pages.map((p) => p.url()));
  const activate = async (id: number) => {
    await panel.evaluate((i) => chrome.tabs.update(i, { active: true }), id);
    await panel.waitForTimeout(300);
  };
  return { panel, pages, ids, activate };
}

const userTurnOf = (request: any) => {
  const msgs = request.body.messages.filter((m: any) => m.role === 'user');
  const c = msgs.at(-1).content;
  return typeof c === 'string' ? c : c.map((p: any) => p.text ?? '').join('');
};
// The stuck-diagnosis question (delegate-task §4.8) follows a run that ended after a failed call; it
// is not the chat's own turn, so these checks look past it.
const isDiagnosisQuestion = (request: any) => userTurnOf(request).startsWith('The task stopped before it was verified');
const lastUserTurn = () => userTurnOf(llm.requests.filter((r) => !isDiagnosisQuestion(r)).at(-1));

test('a chat stays in the tab it started in when the user goes to another tab, until New chat', async ({ context, extensionId }) => {
  const { panel, pages, ids, activate } = await followingPanel(context, extensionId, [site.url + '/', site.url + '/page2.html']);
  const [shop, other] = pages;
  await activate(ids[0]);
  await expect(panel.getByTestId('target')).toContainText('Test Shop Login');
  await expect(panel.getByTestId('target')).not.toContainText('📌');

  await ask(panel, '로그인 해줘 scenario:login');
  await expect(panel.getByTestId('msg-assistant').last()).toHaveText('로그인 완료: 성공');
  await expect(shop.locator('#result')).toHaveText('Welcome test@example.com');
  // The chat took the tab it started in.
  await expect(panel.getByTestId('target')).toContainText('📌');
  await expect(panel.getByTestId('target-note')).toContainText('이 대화는 이 탭에서');

  // The user goes to another tab and asks again: the chat is still in the shop tab.
  await activate(ids[1]);
  await expect(panel.getByTestId('target')).toContainText('Test Shop Login');
  await ask(panel, 'hello');
  expect(lastUserTurn()).toContain('Title: Test Shop Login');
  expect(lastUserTurn()).not.toContain('Title: Search');
  expect(other.url()).toBe(site.url + '/page2.html');

  // New chat lets go: the next chat starts in the tab being viewed.
  await panel.getByTestId('new-chat').click();
  await expect(panel.getByTestId('target')).not.toContainText('📌');
  await expect(panel.getByTestId('target')).toContainText('Search');
  await ask(panel, 'hello');
  expect(lastUserTurn()).toContain('Title: Search');
});

test('picked tabs: the AI only uses those, switches between them, and cannot reach others', async ({ context, openPanel }) => {
  const { page: panel, tabId } = await openPanel(site.url + '/', mockSettings(llm.url));
  const second = await context.newPage();
  await second.goto(site.url + '/page2.html');
  const third = await context.newPage();
  await third.goto(site.url + '/tall.html');
  const ids = await panel.evaluate(async ([b, c]) => {
    const tabs = await chrome.tabs.query({});
    return { second: tabs.find((t) => t.url === b)!.id!, third: tabs.find((t) => t.url === c)!.id! };
  }, [second.url(), third.url()]);

  const select = panel.getByTestId('target-select');
  // The list offers the web pages not picked yet, not the extension's own pages.
  await expect(select.locator('option', { hasText: 'Search' })).toHaveCount(1);
  await expect(select.locator('option', { hasText: 'Palinurus' })).toHaveCount(0);
  await expect(select.locator('option', { hasText: 'Test Shop Login' })).toHaveCount(0);
  await select.selectOption(String(ids.second));
  await expect(panel.getByTestId('scope-tab')).toHaveCount(2);
  await expect(panel.getByTestId('target-note')).toContainText('2개 탭만');

  await ask(panel, 'scenario:echo-tool tool=switch_tab args={"tab":"T2"}');
  await expect(panel.getByTestId('msg-assistant').last()).toContainText('Now working in T2');
  await expect(panel.getByTestId('msg-assistant').last()).toContainText('Title: Search');
  const turn = lastUserTurn();
  expect(turn).toContain('Your tabs');
  expect(turn).toContain('T1 "Test Shop Login"');
  expect(turn).not.toContain('Webtoon Test');

  // A tab the user did not give is refused, and the next request continues in T2.
  await ask(panel, 'tool=switch_tab args={"tab":"T3"}');
  await expect(panel.getByTestId('msg-assistant').last()).toContainText('not one of your tabs');
  expect(lastUserTurn()).toMatch(/T2 "Search" — \S+ \(current\)/);

  // open_tab opens a background tab that joins the chat's tabs; the user's view does not change.
  const activeBefore = await panel.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id);
  await ask(panel, `tool=open_tab args={"url":"${site.url}/tall.html#opened"}`);
  await expect(panel.getByTestId('msg-assistant').last()).toContainText('Opened T3');
  await expect(panel.getByTestId('scope-tab')).toHaveCount(3);
  const activeAfter = await panel.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id);
  expect(activeAfter).toBe(activeBefore);
  expect(third.url()).toBe(site.url + '/tall.html');

  // The exported script keeps a page per tab instead of leaving the switch as a TODO.
  const download = panel.waitForEvent('download');
  await panel.getByTestId('chat-more-btn').click();
  await panel.getByTestId('export-playwright').click();
  const spec = await (await import('node:fs/promises')).readFile((await (await download).path())!, 'utf8');
  expect(spec).toContain('const tabs: Record<string, typeof page> = { "T1": page };');
  expect(spec).toContain(`if (!tabs["T2"]) {\n      tabs["T2"] = await page.context().newPage();\n      await tabs["T2"].goto("${site.url}/page2.html");\n    }\n    page = tabs["T2"];`);
  expect(spec).toContain('const tabs: Record<string, typeof page> = { "T2": page };');
  expect(spec).toContain(`tabs["T3"] = page;\n    await page.goto("${site.url}/tall.html#opened");`);
  expect(spec).not.toContain('TODO: AI가 탭');

  // Removing a tab takes it out of the chat's tabs.
  await panel.getByTestId('scope-remove').first().click();
  await expect(panel.getByTestId('scope-tab')).toHaveCount(2);
  expect(tabId).toBeGreaterThan(0);
});

test('closing every picked tab goes back to the viewed tab, with a notice', async ({ context, extensionId }) => {
  const { panel, pages, ids, activate } = await followingPanel(context, extensionId, [site.url + '/', site.url + '/page2.html']);
  await activate(ids[1]);
  await panel.getByTestId('target-select').selectOption(String(ids[0]));
  await expect(panel.getByTestId('target')).toContainText('📌');
  await expect(panel.getByTestId('target-note')).toContainText('이 탭만');
  await pages[0].close();
  await expect(panel.getByTestId('target-note')).toContainText('닫혀서');
  await expect(panel.getByTestId('target')).not.toContainText('📌');
  await expect(panel.getByTestId('target')).toContainText('Search');
});

test('the chat comes back when the panel is reopened, goes on from it, and New chat clears it', async ({ openPanel, context, extensionId }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await ask(page, 'hello');
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('OK');

  // Reloading the panel page is what closing and reopening the side panel does to it.
  await page.reload();
  await expect(page.getByTestId('msg-user')).toContainText('hello');
  await expect(page.getByTestId('msg-assistant')).toHaveText('OK');

  // Another panel keeps its own chat and does not pick this one up.
  const other = await context.newPage();
  await other.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  await expect(other.getByTestId('chat-input')).toBeVisible();
  await expect(other.getByTestId('msg-user')).toHaveCount(0);
  await other.close();

  await ask(page, 'again');
  const sent = JSON.stringify(llm.requests.at(-1).body.messages);
  expect(sent).toContain('hello');
  expect(sent).toContain('again');

  await page.getByTestId('new-chat').click();
  await expect(page.getByTestId('msg-user')).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId('chat-input')).toBeVisible();
  await expect(page.getByTestId('msg-user')).toHaveCount(0);
});

test('a request the panel closed on shows as stopped and can be continued', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await page.getByTestId('chat-input').fill('scenario:interrupt');
  await page.getByTestId('send').click();
  await expect(page.getByTestId('stop')).toBeVisible();
  // The running request has been saved.
  await expect.poll(() => page.evaluate(async () => JSON.stringify(await chrome.storage.session.get(null)))).toContain('"runFrom"');

  await page.reload();
  await expect(page.getByText('패널이 닫혀 작업이 중간에 멈췄습니다')).toBeVisible();
  await expect(page.getByTestId('stop')).toHaveCount(0);

  await ask(page, '계속');
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('resumed');
  // The cut-off request is still in the conversation the model gets.
  expect(JSON.stringify(llm.requests.at(-1).body.messages)).toContain('scenario:interrupt');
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

test('the UI follows the language setting', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', { ...mockSettings(llm.url), language: 'en' });
  await openAutomation(page);
  await expect(page.getByTestId('settings-screen-auto').locator('.sub-title')).toHaveText('Automation');
  await page.getByTestId('settings-back').click();
  await expect(page.getByTestId('settings-group-auto')).toBeVisible();
  await page.getByTestId('tab-chat').click();
  await expect(page.getByTestId('quick-prompt').first()).toContainText('Summarize');
  await ask(page, 'log in scenario:login');
  await expect(page.getByTestId('msg-tool').first()).toContainText('Type [');
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('로그인 완료: 성공');
  // Switching back to Korean re-renders the panel without reloading it.
  await openSettings(page, 'general');
  await page.getByTestId('language').selectOption('ko');
  await openAutomation(page);
  await expect(page.getByTestId('settings-screen-auto').locator('.sub-title')).toHaveText('자동화');
  await page.getByTestId('settings-back').click();
  await expect(page.getByTestId('settings-group-auto')).toBeVisible();
  await page.getByTestId('tab-chat').click();
  await expect(page.getByTestId('quick-prompt').first()).toContainText('요약');
});

test('snapshot lists labelled images and test-id hints for controls without a usable name', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await ask(page, 'hello');
  const userMsg = llm.requests[0].body.messages.find((m: any) => m.role === 'user').content as string;
  expect(userMsg).toMatch(/\[\d+\] image "User Avatar"/);
  expect(userMsg).toMatch(/\[\d+\] link "1" \{shopping-cart-link\}/);
});

test('a click on a pay/delete/send control waits for the user; deny stops the model, allow lets it through', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/', mockSettings(llm.url));
  await page.getByTestId('chat-input').fill('결제해줘 scenario:pay');
  await page.getByTestId('send').click();
  await expect(page.getByTestId('confirm-bar')).toContainText('Pay now');
  await page.getByTestId('tab-settings').click();
  await expect(page.getByTestId('confirm-bar')).toBeVisible();
  await page.getByTestId('tab-chat').click();
  const asked = llm.requests.length;
  // The answers wake up a moment after the bar appears, and Enter on "allow" never approves.
  await expect(page.getByTestId('confirm-allow')).toBeEnabled();
  await page.getByTestId('confirm-allow').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('confirm-bar')).toBeVisible();
  await expect(target.locator('#result')).toHaveText('');
  // The bar sits right above the composer, not at the top of the chat.
  const barBox = (await page.getByTestId('confirm-bar').boundingBox())!;
  const inputBox = (await page.getByTestId('chat-input').boundingBox())!;
  expect(barBox.y + barBox.height).toBeLessThanOrEqual(inputBox.y);
  expect(inputBox.y - (barBox.y + barBox.height)).toBeLessThan(40);
  await page.getByTestId('confirm-deny').click();
  // The run ends on the "no" itself: the model is not asked again.
  await expect(page.getByText('거부하셔서 그 동작을 하지 않고 멈췄습니다.')).toBeVisible();
  await expect(page.getByTestId('send')).toBeVisible();
  expect(llm.requests.length).toBe(asked);
  await expect(page.getByTestId('confirm-bar')).toHaveCount(0);
  await expect(target.locator('#result')).toHaveText('');
  await expect(page.locator('[data-testid=msg-tool][data-status=error]')).toHaveCount(1);

  await page.getByTestId('chat-input').fill('다시 결제해줘 scenario:pay');
  await page.getByTestId('send').click();
  await expect(page.getByTestId('confirm-bar')).toContainText('Pay now');
  await page.getByTestId('confirm-allow').click();
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('결제 결과: 완료');
  await expect(target.locator('#result')).toHaveText('Paid');

  // Submitting a form whose button pays or sends asks too, also when it is done with Enter.
  await page.getByTestId('new-chat').click();
  await target.goto(site.url + '/transfer.html');
  await page.getByTestId('chat-input').fill('100 보내줘 scenario:transfer');
  await page.getByTestId('send').click();
  await expect(page.getByTestId('confirm-bar')).toContainText('Send money');
  await page.getByTestId('confirm-deny').click();
  await expect(page.getByTestId('send')).toBeVisible();
  await expect(target.locator('#result')).toHaveText('');
  await page.getByTestId('chat-input').fill('다시 100 보내줘 scenario:transfer');
  await page.getByTestId('send').click();
  await page.getByTestId('confirm-allow').click();
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('송금했습니다.');
  await target.goto(site.url + '/');
});

test('asking switched off in an older version: nothing is asked until asking is put back', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/', { ...mockSettings(llm.url), confirmRisky: false });
  await page.getByTestId('chat-input').fill('결제해줘 scenario:pay');
  await page.getByTestId('send').click();
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('결제 결과: 완료');
  expect(await page.getByTestId('confirm-bar').count()).toBe(0);

  await openSettings(page, 'confirm');
  await expect(page.getByTestId('autonomy-not-asking')).toBeVisible();
  await page.getByTestId('autonomy-resume').click();
  await expect(page.getByTestId('autonomy-not-asking')).toHaveCount(0);
  await page.getByTestId('tab-chat').click();
  await page.getByTestId('new-chat').click();
  await target.goto(site.url + '/');
  await page.getByTestId('chat-input').fill('결제해줘 scenario:pay');
  await page.getByTestId('send').click();
  await expect(page.getByTestId('confirm-bar')).toContainText('Pay now');
  await page.getByTestId('confirm-deny').click();
  await expect(page.getByTestId('send')).toBeVisible();
});

test('a pay button is asked about every time, even at the highest level, and no site-wide grant is offered', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/', mockSettings(llm.url));
  await page.getByTestId('chat-input').fill('결제해줘 scenario:pay');
  await page.getByTestId('send').click();
  // The pay button is asked about, with no wider answer on offer.
  await expect(page.getByTestId('confirm-bar')).toContainText('Pay now');
  await expect(page.getByTestId('confirm-pay-note')).toBeVisible();
  await expect(page.getByTestId('confirm-allow-session')).toHaveCount(0);
  await expect(page.getByTestId('confirm-allow-site')).toHaveCount(0);
  await expect(target.locator('#result')).toHaveText('');
  await page.getByTestId('confirm-allow').click();
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('결제 결과: 완료');
  await expect(target.locator('#result')).toHaveText('Paid');

  // Switched off in an older version, and at the highest level: still asked.
  await page.evaluate(async () => {
    const { settings } = await chrome.storage.local.get('settings');
    await chrome.storage.local.set({ settings: { ...settings, alwaysAskPay: false } });
  });
  await openSettings(page, 'confirm');
  await page.getByTestId('autonomy-high').click();
  await page.getByTestId('autonomy-high-confirm').click();
  await expect(page.getByTestId('autonomy-high')).toBeChecked();
  await page.getByTestId('tab-chat').click();
  await page.getByTestId('new-chat').click();
  await target.goto(site.url + '/');
  await page.getByTestId('chat-input').fill('결제해줘 scenario:pay');
  await page.getByTestId('send').click();
  await expect(page.getByTestId('confirm-bar')).toContainText('Pay now');
  await page.getByTestId('confirm-deny').click();
  await expect(page.getByTestId('send')).toBeVisible();
});

test('site limit: another site is refused before any request; a redirect out goes back and stops the run', async ({ openPanel }) => {
  const port = new URL(site.url).port;
  const allowed = `http://allowed.test:${port}`;
  const blocked = `http://blocked.test:${port}`;
  const { page, target } = await openPanel(`${allowed}/`, { ...mockSettings(llm.url), siteLimit: { enabled: true, allow: `allowed.test:${port}` } });
  site.log.length = 0;
  await ask(page, `scenario:sitelimit allowed=${allowed} blocked=${blocked}`);
  await expect(page.getByTestId('msg-error')).toContainText(`Stopped: the page went to ${blocked}/page2.html`);
  await expect(page.getByTestId('msg-assistant').filter({ hasText: 'sitelimit fail' })).toHaveCount(0);
  // The refused navigate sent nothing; only the redirect reached the other host, once.
  const toBlocked = site.log.filter((r) => String(r.headers.host).startsWith('blocked.test') && r.path !== '/favicon.ico');
  expect(toBlocked.map((r) => r.path)).toEqual(['/page2.html']);
  expect(target.url()).toBe(`${allowed}/page2.html`);
  // Web search is off under the limit, in the chat's button too.
  await expect(page.getByTestId('web-toggle')).toBeDisabled();
});

test('console shows approved AI code and manual evaluations separately', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', { ...mockSettings(llm.url), toolGroups: { dev: true } });
  await page.getByTestId('chat-input').fill('scenario:console-eval');
  await page.getByTestId('chat-input').press('Enter');
  await page.getByTestId('confirm-allow').click({ timeout: 8000 });
  await expect(page.getByTestId('msg-assistant').last()).toContainText('evaluated');
  await page.getByTestId('tab-network').click();
  await page.getByTestId('devtools-console').click();
  await expect(page.getByTestId('js-entry')).toContainText('AI › 6 * 7');
  await expect(page.getByTestId('js-output')).toHaveText('42');
  const input = page.getByTestId('js-input');
  await input.fill('console.log("hello");');
  await input.press('Shift+Enter');
  await input.pressSequentially('Promise.resolve(21)');
  await input.press('Enter');
  await expect(page.getByTestId('js-output').last()).toHaveText('hello 21');
  await input.fill('console.log("hello");\nPromise.resolve(21)');
  await input.press('Enter');
  await expect(page.getByTestId('js-count')).toHaveText('2');
  await input.fill('for (let i=0;i<6;i++) console.warn("repeat test")');
  await input.press('Enter');
  await expect(page.getByTestId('console-row').filter({ hasText: 'repeat test' })).toHaveCount(1);
  await expect(page.getByTestId('console-count').last()).toHaveText('6');
  await input.fill('throw new Error("test error")');
  await page.getByTestId('js-run').click();
  await expect(page.getByTestId('js-output').last()).toContainText('test error');
  await page.getByTestId('tab-chat').click();
  await page.getByTestId('tab-network').click();
  await expect(page.getByTestId('js-entry')).toHaveCount(4);
  await page.getByTestId('console-clear').click();
  await expect(page.getByTestId('js-entry')).toHaveCount(0);
});
