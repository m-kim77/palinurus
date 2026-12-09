/**
 * The automation tab with a real model on public QA practice sites, the way a
 * user would test their own app: login, cart, checkout, widgets. Opt-in and slow:
 *   REAL_APPS=1 PROVIDER=openai BASE_URL=http://localhost:8888/v1 API_KEY=… MODEL=… npx playwright test real-apps
 * Every case is written so that a working site yields PASS (negative cases expect the error).
 */
import { expect, openAutoOptions, test } from './fixtures';

test.skip(!process.env.REAL_APPS, 'set REAL_APPS=1');
test.setTimeout(1_800_000);

const PROVIDER = process.env.PROVIDER ?? 'ollama';
const MODEL = process.env.MODEL ?? 'qwen3:8b';
const settings = {
  providers: [
    {
      id: 'p',
      name: PROVIDER,
      kind: PROVIDER,
      baseUrl: process.env.BASE_URL ?? 'http://localhost:11434',
      apiKey: process.env.API_KEY,
      model: MODEL,
      numCtx: Number(process.env.NUM_CTX ?? 16384),
      think: true,
    },
  ],
  activeProviderId: 'p',
  language: 'ko',
  stepLimit: 25,
  autoAttachPage: true,
  confirmRisky: false, // unattended: nobody is there to press Allow
};

async function runCases(page: import('@playwright/test').Page, url: string, cases: string[]) {
  await page.getByTestId('tab-auto').click();
  await page.getByTestId('auto-cases').fill(cases.join('\n\n'));
  await openAutoOptions(page);
  await page.getByTestId('auto-use-url').check();
  await page.getByTestId('auto-url').fill(url);
  const t0 = Date.now();
  await page.getByTestId('auto-run').click();
  await expect(page.getByTestId('auto-run')).toBeVisible({ timeout: 1_700_000 });
  const statuses = await page.getByTestId('auto-status').allInnerTexts();
  const cards = await page.getByTestId('auto-case').allInnerTexts();
  console.log(`\n=== ${url} [${MODEL}] ${Math.round((Date.now() - t0) / 1000)}s: ${statuses.join(', ')}`);
  for (const c of cards) console.log('  ' + c.replace(/\s+/g, ' ').slice(0, 320));
  if (process.env.REPORT_DIR) {
    // The recorded run as a Playwright spec, to replay without a model (see tests/e2e/replay.config.ts).
    const download = page.waitForEvent('download');
    await page.getByTestId('auto-playwright').click();
    const name = `${new URL(url).host.replace(/\W+/g, '-')}.spec.ts`;
    await (await download).saveAs(`${process.env.REPORT_DIR}/${name}`);
    console.log(`  playwright spec: ${process.env.REPORT_DIR}/${name}`);
    // Full results (answers, tool calls, tool errors) for looking into a failure afterwards.
    const stored = await page.evaluate(() => chrome.storage.local.get('automation'));
    const { writeFileSync } = await import('node:fs');
    writeFileSync(`${process.env.REPORT_DIR}/${name.replace(/\.spec\.ts$/, '')}.results.json`, JSON.stringify(stored, null, 2));
  }
  return statuses;
}

test(`[${MODEL}] saucedemo: login, cart, checkout, sorting, locked-out user`, async ({ openPanel }) => {
  const { page } = await openPanel('https://www.saucedemo.com/', settings);
  const statuses = await runCases(page, 'https://www.saucedemo.com/', [
    '@user = standard_user\n@pw = secret_sauce',
    '로그인: 아이디 {{user}}, 비밀번호 {{pw}} 로 로그인해줘.\n기대 결과: 상품 목록(Products) 페이지가 열린다.',
    '장바구니: {{user}} / {{pw}} 로 로그인한 뒤 Sauce Labs Backpack을 장바구니에 담고 장바구니 아이콘을 눌러줘.\n기대 결과: 장바구니 페이지에 Sauce Labs Backpack이 1개 있다.',
    '주문: {{user}} / {{pw}} 로 로그인해서 Sauce Labs Bike Light를 담고 장바구니에서 Checkout을 누른 다음 First Name에 Gildong, Last Name에 Hong, Zip에 12345를 입력하고 Continue, 그다음 Finish를 눌러줘.\n기대 결과: 주문 완료 메시지(Thank you for your order)가 보인다.',
    '정렬: {{user}} / {{pw}} 로 로그인한 뒤 정렬 드롭다운에서 Price (low to high)를 선택해줘.\n기대 결과: 첫 번째 상품이 Sauce Labs Onesie($7.99)다.',
    '잠긴 계정: 아이디 locked_out_user, 비밀번호 {{pw}} 로 로그인을 시도해줘.\n기대 결과: 로그인되지 않고 "locked out"이라는 오류 메시지가 보인다.',
  ]);
  expect(statuses).toEqual(['PASS', 'PASS', 'PASS', 'PASS', 'PASS']);
});

test(`[${MODEL}] the-internet: dropdown, checkboxes, dynamic loading, alerts, hover, iframe editor`, async ({ openPanel }) => {
  const { page } = await openPanel('https://the-internet.herokuapp.com/', settings);
  const statuses = await runCases(page, 'https://the-internet.herokuapp.com/', [
    'Dropdown 페이지로 가서 드롭다운에서 Option 2를 선택해줘.\n기대 결과: 드롭다운에 Option 2가 선택되어 있다.',
    'Checkboxes 페이지로 가서 첫 번째 체크박스를 체크해줘.\n기대 결과: 두 체크박스가 모두 체크된 상태다.',
    'Dynamic Loading 페이지의 Example 1로 가서 Start를 누르고 결과가 나올 때까지 기다려줘.\n기대 결과: "Hello World!" 문구가 보인다.',
    'JavaScript Alerts 페이지로 가서 "Click for JS Confirm" 버튼을 누르고 확인창을 OK로 닫아줘.\n기대 결과: 결과 영역에 "You clicked: Ok"가 보인다.',
    'Hovers 페이지로 가서 첫 번째 아바타 이미지에 마우스를 올려줘.\n기대 결과: "name: user1" 글자가 나타난다.',
    'Inputs 페이지로 가서 숫자 입력칸에 42를 입력해줘.\n기대 결과: 입력칸 값이 42다.',
  ]);
  expect(statuses).toEqual(['PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS']);
});
