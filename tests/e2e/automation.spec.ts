import { expect, mockSettings, openAutoOptions, openSettings, test } from './fixtures';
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

const CASES = [
  '# comment line is ignored',
  '1. 저장 버튼 알림 scenario:qa-pass\n기대 결과: "Draft saved!" 알림이 뜬다.',
  'Break it 버튼 scenario:qa-fail\n기대 결과: 아무 오류 없이 동작한다.',
  'TC3: 판정 없는 케이스 scenario:qa-noverdict',
].join('\n\n');

test('automation tab runs each case in a fresh conversation, judges PASS/FAIL and collects page errors', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await page.getByTestId('tab-auto').click();
  await page.getByTestId('auto-cases').fill(CASES);
  await expect(page.getByTestId('auto-run')).toContainText('3개 케이스');
  await openAutoOptions(page);
  await page.getByTestId('auto-use-url').check();
  await page.getByTestId('auto-url').fill(site.url + '/');
  await page.getByTestId('auto-run').click();
  await expect(page.getByTestId('auto-run')).toBeVisible({ timeout: 60_000 });

  const statuses = await page.getByTestId('auto-status').allInnerTexts();
  expect(statuses).toEqual(['PASS', 'FAIL', '판정 없음']);
  await expect(page.getByTestId('auto-summary')).toContainText('1개 통과');
  await expect(page.getByTestId('auto-summary')).toContainText('1개 실패');
  const cases = page.getByTestId('auto-case');
  await expect(cases.nth(0)).toContainText('저장 버튼 알림');
  await expect(cases.nth(0)).not.toContainText('1. 1.');
  await expect(cases.nth(1)).toContainText('FAIL - 스크립트 오류');
  await expect(cases.nth(1).getByTestId('auto-evidence')).toContainText('TypeError');
  // Cases that did not pass keep a screenshot of the final page state.
  await expect(cases.nth(1).getByTestId('auto-shot')).toBeVisible();
  await expect(cases.nth(0).getByTestId('auto-shot')).toHaveCount(0);
  await expect(cases.nth(2)).toContainText('판정 없는 케이스');

  // Every case started a new conversation: its first request carries only its own user turn.
  const firstOf = (tag: string) => llm.requests.find((r) => JSON.stringify(r.body.messages).includes(tag))!.body.messages;
  const failMsgs = firstOf('scenario:qa-fail');
  expect(failMsgs.filter((m: any) => m.role === 'user')).toHaveLength(1);
  expect(JSON.stringify(failMsgs)).not.toContain('scenario:qa-pass');
  expect(failMsgs[1].content).toContain('결과: PASS');

  // One case can be rerun on its own; the others keep their result.
  await cases.nth(2).getByTestId('auto-rerun').click();
  await expect(page.getByTestId('auto-run')).toBeVisible({ timeout: 60_000 });
  expect(await page.getByTestId('auto-status').allInnerTexts()).toEqual(['PASS', 'FAIL', '판정 없음']);

  // The results survive reopening the panel and export as Markdown.
  await page.reload();
  await page.getByTestId('tab-auto').click();
  await expect(page.getByTestId('auto-status')).toHaveCount(3);
  // The tab opens on the cases; the results of the last run are one press away.
  await expect(page.getByTestId('auto-cases')).toBeVisible();
  await page.getByTestId('auto-view-results').click();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: '.md' }).click();
  const md = await (await import('node:fs/promises')).readFile((await (await download).path())!, 'utf8');
  expect(md).toContain('| 1 | PASS |');
  expect(md).toContain('| 2 | FAIL |');
  expect(md).toContain('JavaScript 오류: Uncaught TypeError');
  expect(md).toContain('![마지막 화면](data:image/jpeg;base64,');
  const htmlDownload = page.waitForEvent('download');
  await page.getByTestId('auto-html').click();
  const html = await (await import('node:fs/promises')).readFile((await (await htmlDownload).path())!, 'utf8');
  expect(html).toContain('<!doctype html>');
  expect(html).toContain('Uncaught TypeError');
  expect(html).toContain('<img src="data:image/jpeg;base64,');
  const specDownload = page.waitForEvent('download');
  await page.getByTestId('auto-playwright').click();
  const spec = await (await import('node:fs/promises')).readFile((await (await specDownload).path())!, 'utf8');
  expect(spec).toContain("import { test, expect } from '@playwright/test';");
  expect(spec).toContain("await page.getByRole(\"button\", { name: \"Save draft\", exact: true }).click();");
  expect(spec).toContain("await page.getByRole(\"button\", { name: \"Break it\", exact: true }).click();");
  expect(spec).toContain('// 기록 당시 결과: PASS');
  expect((await (await specDownload).suggestedFilename())).toMatch(/\.spec\.ts$/);
});

test('variables are substituted and "stop at the first failure" leaves the rest unrun', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await page.getByTestId('tab-auto').click();
  await page.getByTestId('auto-cases').fill('@who = tester\n\n저장 {{who}} scenario:qa-pass\n\nBreak scenario:qa-fail\n\n판정 없음 scenario:qa-noverdict');
  await expect(page.getByTestId('auto-run')).toContainText('3개 케이스');
  await openAutoOptions(page);
  await page.getByTestId('auto-stop-on-fail').check();
  await page.getByTestId('auto-run').click();
  await expect(page.getByTestId('auto-run')).toBeVisible({ timeout: 60_000 });
  expect(await page.getByTestId('auto-status').allInnerTexts()).toEqual(['PASS', 'FAIL', '대기']);
  await expect(page.getByTestId('auto-case').first()).toContainText('저장 tester');
  expect(JSON.stringify(llm.requests.map((r) => r.body.messages))).not.toContain('qa-noverdict');
});

test('run history keeps earlier runs and flags cases whose result changed', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await page.getByTestId('tab-auto').click();
  await page.getByTestId('auto-cases').fill('저장 scenario:qa-pass\n\nBreak scenario:qa-fail');
  await openAutoOptions(page);
  await page.getByTestId('auto-use-url').check();
  await page.getByTestId('auto-url').fill(site.url + '/');
  await page.getByTestId('auto-run').click();
  await expect(page.getByTestId('auto-run')).toBeVisible({ timeout: 60_000 });
  expect(await page.getByTestId('auto-status').allInnerTexts()).toEqual(['PASS', 'FAIL']);
  await expect(page.getByTestId('auto-changed')).toHaveCount(0);
  // The site gets "fixed" (the button no longer throws): the same case now passes and is flagged as changed.
  await openAutoOptions(page);
  await page.getByTestId('auto-url').fill(site.url + '/?fixed=1');
  await page.getByTestId('auto-run').click();
  await expect(page.getByTestId('auto-run')).toBeVisible({ timeout: 60_000 });
  expect(await page.getByTestId('auto-status').allInnerTexts()).toEqual(['PASS', 'PASS']);
  await expect(page.getByTestId('auto-changed')).toHaveCount(1);
  await expect(page.getByTestId('auto-changed')).toContainText('지난번엔 실패');
  const history = page.getByTestId('auto-history');
  await expect(history.locator('option')).toHaveCount(3);
  await history.selectOption({ index: 2 });
  expect(await page.getByTestId('auto-status').allInnerTexts()).toEqual(['PASS', 'FAIL']);
  // Every export is of the run on screen, the JSON one too.
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: '.json' }).click();
  const json = JSON.parse(await (await import('node:fs/promises')).readFile((await (await download).path())!, 'utf8'));
  expect(json.results.map((r: { status: string }) => r.status)).toEqual(['pass', 'fail']);
});

test('AI-suggested test cases land in the case list', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await page.getByTestId('tab-auto').click();
  await page.getByTestId('auto-cases').fill('기존 케이스');
  await page.getByTestId('auto-suggest').click();
  await expect(page.getByTestId('auto-suggest')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('auto-cases')).toHaveValue(/기존 케이스\n\n로그인 폼에[\s\S]*기대 결과: 검색창이 있는 페이지가 열린다\./);
  await expect(page.getByTestId('auto-run')).toContainText('3개 케이스');
  // Suggesting only looks at the site: the model is given no tool that changes the page.
  const tools = llm.requests.at(-1)!.body.tools.map((x: { function: { name: string } }) => x.function.name);
  expect(tools).toContain('get_page_text');
  for (const name of ['click', 'type', 'select_option', 'press_key', 'upload_file', 'hover']) expect(tools).not.toContain(name);
});

test('automation and chat do not run at the same time', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await page.getByTestId('tab-auto').click();
  await page.getByTestId('auto-cases').fill('scenario:far');
  await page.getByTestId('auto-run').click();
  // A run brings up the results, and the running case shows the step it is on.
  await expect(page.getByTestId('auto-live-steps')).toContainText('클릭');
  await page.getByTestId('tab-chat').click();
  await page.getByTestId('chat-input').fill('hello');
  await expect(page.getByTestId('send')).toBeDisabled();
  await page.getByTestId('tab-auto').click();
  await expect(page.getByTestId('auto-run')).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('tab-chat').click();
  await page.getByTestId('chat-input').fill('hello');
  await expect(page.getByTestId('send')).toBeEnabled();
});

test('the suite menu closes on Escape from the ⋯ button, and the English tab names fit a narrow panel', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', { ...mockSettings(llm.url), language: 'en' });
  await page.setViewportSize({ width: 360, height: 700 });
  for (const tab of await page.getByRole('tab').all()) {
    expect(await tab.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  await page.getByTestId('tab-auto').click();
  await page.getByTestId('suite-menu').click();
  await expect(page.getByTestId('suite-menu-items')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('suite-menu-items')).toHaveCount(0);
});

test('cases export as a text file and load back from one', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await page.getByTestId('tab-auto').click();
  await page.getByTestId('auto-cases').fill('@who = tester\n\n첫 케이스 {{who}}\n\n둘째 케이스');
  const download = page.waitForEvent('download');
  await page.getByTestId('suite-menu').click();
  await page.getByTestId('cases-export').click();
  const path = (await (await download).path())!;
  const fs = await import('node:fs/promises');
  expect(await fs.readFile(path, 'utf8')).toBe('@who = tester\n\n첫 케이스 {{who}}\n\n둘째 케이스');
  await page.getByTestId('auto-cases').fill('기존');
  await page.getByTestId('cases-import').setInputFiles(path);
  await expect(page.getByTestId('auto-cases')).toHaveValue('기존\n\n@who = tester\n\n첫 케이스 {{who}}\n\n둘째 케이스');
  await expect(page.getByTestId('auto-run')).toContainText('3개 케이스');
});

test('a missing verdict line is asked for once more, without tools', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await page.getByTestId('tab-auto').click();
  await page.getByTestId('auto-cases').fill('늦은 판정 scenario:qa-late-verdict');
  await page.getByTestId('auto-run').click();
  await expect(page.getByTestId('auto-run')).toBeVisible({ timeout: 60_000 });
  expect(await page.getByTestId('auto-status').allInnerTexts()).toEqual(['PASS']);
  const last = llm.requests.at(-1)!.body;
  expect(last.messages.at(-1).content).toContain('한 줄로만');
  expect(last.tools ?? []).toHaveLength(0);
});

test('a run, its results and unsent drafts survive a look at another tab', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await page.getByTestId('tab-chat').click();
  await page.getByTestId('chat-input').fill('보내지 않은 초안');
  await page.getByTestId('tab-auto').click();
  await page.getByTestId('auto-cases').fill('느린 케이스 scenario:qa-slow');
  await page.getByTestId('auto-run').click();
  await expect(page.getByTestId('auto-stop')).toBeVisible();
  await page.getByTestId('tab-chat').click();
  await expect(page.getByTestId('chat-input')).toHaveValue('보내지 않은 초안');
  await page.getByTestId('tab-auto').click();
  // Still running, and still stoppable.
  await expect(page.getByTestId('auto-stop')).toBeVisible();
  await expect(page.getByTestId('auto-run')).toBeVisible({ timeout: 60_000 });
  expect(await page.getByTestId('auto-status').allInnerTexts()).toEqual(['PASS']);
  await expect(page.getByTestId('auto-history')).toBeVisible();
  // A case typed right before leaving is kept too.
  await page.getByTestId('auto-view-cases').click();
  await page.getByTestId('auto-cases').fill('새로 쓴 케이스');
  await page.getByTestId('tab-network').click();
  await page.getByTestId('tab-auto').click();
  await expect(page.getByTestId('auto-cases')).toHaveValue('새로 쓴 케이스');
  await page.reload();
  await page.getByTestId('tab-auto').click();
  await expect(page.getByTestId('auto-cases')).toHaveValue('새로 쓴 케이스');
  expect(await page.getByTestId('auto-status').allInnerTexts()).toEqual(['PASS']);
});

test('a PASS is overruled when the page threw during the case', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await page.getByTestId('tab-auto').click();
  await page.getByTestId('auto-cases').fill('Break it 눌러보기 scenario:qa-blind-pass');
  await page.getByTestId('auto-run').click();
  await expect(page.getByTestId('auto-run')).toBeVisible({ timeout: 60_000 });
  expect(await page.getByTestId('auto-status').allInnerTexts()).toEqual(['FAIL']);
  await expect(page.getByTestId('auto-case')).toContainText('모델은 PASS로 판정했지만');
  await expect(page.getByTestId('auto-case')).toContainText('TypeError');
});

test('case setup overrides the suite start page and explicit checks run and export', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/page2.html', mockSettings(llm.url));
  await page.getByTestId('tab-auto').click();
  await openAutoOptions(page);
  await page.getByTestId('auto-use-url').check();
  await page.getByTestId('auto-url').fill(site.url + '/page2.html');
  await page.getByTestId('auto-cases').fill([
    '@base = ' + site.url,
    '',
    '저장 scenario:qa-pass',
    '준비 URL: {{base}}/?fresh=1',
    '준비: 로그인 상태를 확인한다.',
    '검증 문구: Alert closed',
    '검증 URL: /?fresh=1',
    '검증 값: ["#email", ""]',
    '',
    '잘못된 기대 결과 scenario:qa-glance',
    'Check text: This text is absent',
  ].join('\n'));
  await page.getByTestId('auto-run').click();
  await expect(page.getByTestId('auto-run')).toBeVisible({ timeout: 60_000 });
  const cards = page.getByTestId('auto-case');
  await expect(cards.first()).toContainText('검증 3개 통과');
  await expect(cards.nth(1)).toContainText('FAIL - 검증 실패 (1번)');
  const firstUserTurn = JSON.stringify(llm.requests[0].body.messages);
  expect(firstUserTurn.indexOf('로그인 상태를 확인한다')).toBeLessThan(firstUserTurn.indexOf('저장 scenario:qa-pass'));
  expect(firstUserTurn).not.toContain('검증 문구: Alert closed');

  const download = page.waitForEvent('download');
  await page.getByTestId('auto-playwright').click();
  const spec = await (await import('node:fs/promises')).readFile((await (await download).path())!, 'utf8');
  expect(spec).toContain(`await page.goto("${site.url}/?fresh=1");`);
  expect(spec).toContain(`await expect(page.locator('body')).toContainText("Alert closed"`);
  expect(spec).toContain(`await expect(page).toHaveURL((url) => url.pathname + url.search + url.hash === "/?fresh=1"`);
  expect(spec).toContain(`await expect(page.locator("css=#email")).toHaveValue(""`);
});

for (const fromChromePage of [false, true]) {
  test(`a start page that answers 503 fails the case from a ${fromChromePage ? 'Chrome' : 'web'} page`, async ({ openPanel }) => {
    const { page } = await openPanel(fromChromePage ? 'chrome://version/' : site.url + '/', mockSettings(llm.url));
    await page.getByTestId('tab-auto').click();
    await page.getByTestId('auto-cases').fill('첫 화면 확인 scenario:qa-glance');
    await openAutoOptions(page);
    await page.getByTestId('auto-use-url').check();
    await page.getByTestId('auto-url').fill(site.url + '/status/503');
    await page.getByTestId('auto-run').click();
    await expect(page.getByTestId('auto-run')).toBeVisible({ timeout: 60_000 });
    expect(await page.getByTestId('auto-status').allInnerTexts()).toEqual(['FAIL']);
    await expect(page.getByTestId('auto-evidence')).toContainText('503');
  });
}

test('cases imported from a settings backup show up in the open automation tab at once', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await page.getByTestId('tab-auto').click();
  await page.getByTestId('auto-cases').fill('기존 케이스');
  await openSettings(page, 'backup');
  const fs = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const file = join(await fs.mkdtemp(join(tmpdir(), 'bp-backup-')), 'backup.json');
  await fs.writeFile(file, JSON.stringify({ app: 'palinurus', version: 1, settings: mockSettings(llm.url), automation: { text: '가져온 케이스 하나\n\n가져온 케이스 둘', startUrl: site.url + '/page2.html', useStartUrl: true } }));
  await page.getByTestId('backup-import').setInputFiles(file);
  await expect(page.getByText(/불러왔습니다: .*자동화 케이스/)).toBeVisible();
  await page.getByTestId('tab-auto').click();
  await expect(page.getByTestId('auto-cases')).toHaveValue('가져온 케이스 하나\n\n가져온 케이스 둘');
  await expect(page.getByTestId('auto-url')).toHaveValue(site.url + '/page2.html');
  await expect(page.getByTestId('auto-run')).toContainText('2개 케이스');
  // Its own edits keep working afterwards.
  await page.getByTestId('auto-cases').fill('다시 고친 케이스');
  await page.reload();
  await page.getByTestId('tab-auto').click();
  await expect(page.getByTestId('auto-cases')).toHaveValue('다시 고친 케이스');
});

test('a password named in the request or the case is masked in what is exported', async ({ openPanel }) => {
  const fs = await import('node:fs/promises');
  const read = async (p: Promise<import('@playwright/test').Download>) => fs.readFile((await (await p).path())!, 'utf8');
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  // Chat: the request itself names the password typed into the password field.
  await page.getByTestId('chat-input').fill('비밀번호 hunter2 로 로그인 scenario:login');
  await page.getByTestId('send').click();
  await expect(page.getByTestId('send')).toBeVisible({ timeout: 60_000 });
  let download = page.waitForEvent('download');
  await page.getByTestId('chat-more-btn').click();
  await page.getByTestId('export-chat').click();
  const md = await read(download);
  expect(md).toContain('비밀번호 •••• 로 로그인');
  expect(md).not.toContain('hunter2');
  download = page.waitForEvent('download');
  await page.getByTestId('chat-more-btn').click();
  await page.getByTestId('export-playwright').click();
  expect(await read(download)).not.toContain('hunter2');

  // Automation: the same in a case, its report and its script.
  await page.getByTestId('tab-auto').click();
  await page.getByTestId('auto-cases').fill('Password 칸에 hunter2 입력해서 로그인 scenario:login');
  await openAutoOptions(page);
  await page.getByTestId('auto-use-url').check();
  await page.getByTestId('auto-url').fill(site.url + '/');
  await page.getByTestId('auto-run').click();
  await expect(page.getByTestId('auto-run')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('auto-case')).toContainText('Password 칸에 •••• 입력');
  for (const button of [page.getByRole('button', { name: '.md' }), page.getByTestId('auto-html'), page.getByRole('button', { name: '.json' }), page.getByTestId('auto-playwright')]) {
    download = page.waitForEvent('download');
    await button.click();
    expect(await read(download)).not.toContain('hunter2');
  }
  // The case box keeps what the user wrote, and the case can still be rerun.
  await expect(page.getByTestId('auto-cases')).toHaveValue(/hunter2/);
  await expect(page.getByTestId('auto-rerun')).toBeVisible();
});

test('a case is skipped or given its own start address from the list, saved as @옵션 lines in its text', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await page.getByTestId('tab-auto').click();
  await page.getByTestId('auto-cases').fill('저장 scenario:qa-pass\n\nBreak scenario:qa-fail\n\n판정 없음 scenario:qa-noverdict');
  await page.getByTestId('auto-cases-mode-list').click();
  const items = page.getByTestId('case-item');
  await expect(items).toHaveCount(3);
  await items.nth(1).getByRole('button').first().click();
  await page.getByTestId('case-opt-skip').check();
  await expect(items.nth(1)).toContainText('건너뜀');
  await items.nth(2).getByRole('button').first().click();
  await page.getByTestId('case-opt-start').fill(site.url + '/page2.html');
  await page.getByTestId('case-opt-start').press('Enter');
  // The options live in the case text, so the editor and the .txt export carry them.
  await page.getByTestId('auto-cases-mode-text').click();
  await expect(page.getByTestId('auto-cases')).toHaveValue(
    `저장 scenario:qa-pass\n\nBreak scenario:qa-fail\n@옵션 건너뛰기\n\n판정 없음 scenario:qa-noverdict\n@옵션 시작 주소: ${site.url}/page2.html`,
  );
  await expect(page.getByTestId('auto-run')).toContainText('3개 케이스');
  await page.getByTestId('auto-run').click();
  await expect(page.getByTestId('auto-run')).toBeVisible({ timeout: 60_000 });
  expect(await page.getByTestId('auto-status').allInnerTexts()).toEqual(['PASS', '건너뜀', '판정 없음']);
  await expect(page.getByTestId('auto-summary')).toContainText('1개 건너뜀');
  // The model never saw the option lines, and the third case began on its own page.
  expect(JSON.stringify(llm.requests.map((r) => r.body.messages))).not.toContain('@옵션');
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: '.json' }).click();
  const json = JSON.parse(await (await import('node:fs/promises')).readFile((await (await download).path())!, 'utf8'));
  expect(json.results[2].startUrl).toBe(`${site.url}/page2.html`);
  expect(json.results[1].status).toBe('skipped');
  // Running the skipped case on its own still runs it.
  await page.getByTestId('auto-case').nth(1).getByTestId('auto-rerun').click();
  await expect(page.getByTestId('auto-run')).toBeVisible({ timeout: 60_000 });
  expect(await page.getByTestId('auto-status').allInnerTexts()).toEqual(['PASS', 'FAIL', '판정 없음']);
});

test('requests of a case that did not pass are kept, reopen from its row, and are listed and deleted under storage', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await page.getByTestId('tab-auto').click();
  await page.getByTestId('auto-cases').fill(CASES);
  await openAutoOptions(page);
  await page.getByTestId('auto-use-url').check();
  await page.getByTestId('auto-url').fill(site.url + '/');
  await page.getByTestId('auto-run').click();
  await expect(page.getByTestId('auto-run')).toBeVisible({ timeout: 60_000 });

  // Only what did not pass keeps its requests (the default setting).
  const cases = page.getByTestId('auto-case');
  await expect(cases.nth(0).getByTestId('auto-requests')).toHaveCount(0);
  await expect(cases.nth(1).getByTestId('auto-requests')).toContainText(/요청 \d+건 보기/);

  // They open in the developer tools view, marked as saved, without the recording controls.
  await cases.nth(1).getByTestId('auto-requests').click();
  await expect(page.getByTestId('saved-requests-bar')).toContainText('Break it 버튼');
  await expect(page.getByTestId('net-row').first()).toBeVisible();
  await expect(page.getByTestId('net-toggle')).toHaveCount(0);
  await page.getByTestId('saved-requests-close').click();
  await expect(page.getByTestId('auto-summary')).toBeVisible();
  // Pressing a tab ends the visit: Developer tools is the live log again, not the saved set.
  await cases.nth(1).getByTestId('auto-requests').click();
  await expect(page.getByTestId('saved-requests-bar')).toBeVisible();
  await page.getByTestId('tab-chat').click();
  await page.getByTestId('tab-network').click();
  await expect(page.getByTestId('saved-requests-bar')).toHaveCount(0);
  await page.getByTestId('tab-auto').click();

  // Settings → storage lists the run, its screenshots and the saved requests with sizes.
  await openSettings(page, 'storage');
  await expect(page.getByTestId('storage-total')).toContainText(/B/);
  await expect(page.getByTestId('storage-group-run').getByTestId('storage-item')).toHaveCount(1);
  await expect(page.getByTestId('storage-group-shots').getByTestId('storage-item')).toHaveCount(1);
  const saved = page.getByTestId('storage-group-requests').getByTestId('storage-item');
  await expect(saved).toHaveCount(2);

  // Several are picked and deleted at once, after a second press.
  await page.getByTestId('storage-group-requests').getByRole('checkbox').first().check();
  await page.getByTestId('storage-group-shots').getByRole('checkbox').first().check();
  await expect(page.getByTestId('storage-actions')).toContainText('3개 선택');
  await page.getByTestId('storage-delete').click();
  await page.getByTestId('storage-delete-confirm').click();
  await expect(page.getByTestId('storage-group-requests')).toHaveCount(0);
  await expect(page.getByTestId('storage-group-shots')).toHaveCount(0);
  await expect(page.getByTestId('storage-group-run').getByTestId('storage-item')).toHaveCount(1);

  // The results lost their screenshots but kept their verdicts; the deleted requests say so.
  await page.getByTestId('tab-auto').click();
  await page.getByTestId('auto-view-results').click();
  expect(await page.getByTestId('auto-status').allInnerTexts()).toEqual(['PASS', 'FAIL', '판정 없음']);
  await expect(page.getByTestId('auto-shot')).toHaveCount(0);
  await cases.nth(1).getByTestId('auto-requests').click();
  await expect(page.getByTestId('saved-requests-bar')).toContainText('지워졌습니다');
  await page.getByTestId('saved-requests-close').click();

  // With the setting off nothing is kept.
  await openSettings(page, 'storage');
  await page.getByTestId('save-requests').selectOption('off');
  await page.getByTestId('tab-auto').click();
  await page.getByTestId('auto-run').click();
  await expect(page.getByTestId('auto-run')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('auto-requests')).toHaveCount(0);
});
