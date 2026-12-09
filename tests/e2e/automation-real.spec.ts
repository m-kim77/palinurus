/**
 * The automation tab with a real model on the planted-bug "Test Mall": the
 * whole QA flow a user would run on their own site. Opt-in:
 *   QA=1 npx playwright test automation-real                                   # Ollama qwen3:8b
 *   QA=1 PROVIDER=openai BASE_URL=http://localhost:8888/v1 API_KEY=… MODEL=… npx playwright test automation-real
 */
import { expect, openAutoOptions, test } from './fixtures';
import { startQaSite } from './servers';

test.skip(!process.env.QA, 'set QA=1');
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
  stepLimit: 20,
  autoAttachPage: true,
  confirmRisky: false, // unattended: nobody is there to press Allow
};

const CASES = [
  '쿠폰 적용: 무선 마우스와 USB 허브를 장바구니에 담고, 쿠폰 코드에 WELCOME10을 입력한 다음 쿠폰 적용을 눌러줘.\n기대 결과: 쿠폰이 적용되었다는 메시지가 보이고 합계가 10% 할인된다.',
  '뉴스레터: 뉴스레터 이메일에 qa@example.com을 입력하고 구독하기를 눌러줘.\n기대 결과: 구독이 완료되었다는 메시지가 보인다.',
  '회원가입 검증: 회원가입에서 이메일에 abc, 비밀번호에 test1234를 입력하고 가입하기를 눌러줘.\n기대 결과: 이메일 형식 오류 메시지가 보이고 가입은 완료되지 않는다.',
].join('\n\n');

test(`[${MODEL}] automation tab finds the planted bugs and passes the clean site`, async ({ openPanel }) => {
  const buggy = await startQaSite(true);
  const clean = await startQaSite(false);
  try {
    const { page } = await openPanel(buggy.url + '/', settings);
    await page.getByTestId('tab-auto').click();
    await page.getByTestId('auto-cases').fill(CASES);
    await openAutoOptions(page);
    await page.getByTestId('auto-use-url').check();

    const run = async (url: string) => {
      await openAutoOptions(page);
      await page.getByTestId('auto-url').fill(url + '/');
      const t0 = Date.now();
      await page.getByTestId('auto-run').click();
      await expect(page.getByTestId('auto-run')).toBeVisible({ timeout: 1_700_000 });
      const statuses = await page.getByTestId('auto-status').allInnerTexts();
      const cards = await page.getByTestId('auto-case').allInnerTexts();
      console.log(`\n=== ${url} [${MODEL}] ${Math.round((Date.now() - t0) / 1000)}s: ${statuses.join(', ')}`);
      for (const c of cards) console.log('  ' + c.replace(/\s+/g, ' ').slice(0, 300));
      return { statuses, cards };
    };

    const b = await run(buggy.url);
    expect(b.statuses).toEqual(['FAIL', 'FAIL', 'FAIL']);
    // The evidence is collected even if the model's wording differs.
    expect(b.cards[0]).toMatch(/실패한 요청.*500/);
    expect(b.cards[1]).toMatch(/JavaScript 오류.*TypeError/);

    const c = await run(clean.url);
    expect(c.statuses).toEqual(['PASS', 'PASS', 'PASS']);
  } finally {
    buggy.close();
    clean.close();
  }
});
