/**
 * End-to-end with a real local model. Opt-in:
 *   REAL_LLM=1 npx playwright test real-llm                                   # Ollama qwen3:8b
 *   REAL_LLM=1 PROVIDER=openai BASE_URL=http://localhost:8888/v1 API_KEY=sk-unsloth-… MODEL=… npx playwright test real-llm
 * THINK=0 turns thinking off (Ollama: `think`, OpenAI-compatible: chat_template_kwargs.enable_thinking).
 * VISION=1 sends screenshots too (vision models only).
 */
import { ask, expect, test } from './fixtures';
import { startSite } from './servers';

const PROVIDER = process.env.PROVIDER ?? 'ollama';
const MODEL = process.env.MODEL ?? process.env.OLLAMA_MODEL ?? 'qwen3:8b';
let site: Awaited<ReturnType<typeof startSite>>;

test.skip(!process.env.REAL_LLM, 'set REAL_LLM=1 to run against a real local model');
test.setTimeout(240_000);

test.beforeAll(async () => {
  site = await startSite();
});
test.afterAll(() => site?.close());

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
      think: process.env.THINK !== '0',
      vision: !!process.env.VISION,
    },
  ],
  activeProviderId: 'p',
  stepLimit: 15,
  autoAttachPage: true,
  confirmRisky: false, // unattended: nobody is there to press Allow
};

/** A four-step plan takes a local 8B model several minutes; the helper's default 80 s is for one step. */
const LONG_REQUEST_TIMEOUT_MS = 6 * 60_000;

async function timed<T>(label: string, fn: () => Promise<T>) {
  const t0 = Date.now();
  const r = await fn();
  console.log(`  ⏱ ${label}: ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  return r;
}

test(`[${MODEL}] answers a question about the page`, async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', settings);
  await timed('page question', () => ask(page, '이 페이지 제목(h1)이 뭐야? 한 단어로만 답해.'));
  await expect(page.getByTestId('msg-error')).toHaveCount(0);
  await expect(page.getByTestId('msg-assistant').last()).toContainText(/Test Shop/i);
});

test(`[${MODEL}] fills and submits the login form`, async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/', settings);
  await timed('login form', () => ask(page, 'Email 칸에 test@example.com, Password 칸에 hunter2 를 입력하고 Log in 버튼을 눌러줘.'));
  const tools = await page.getByTestId('msg-tool').allInnerTexts();
  console.log('  tools:', tools.join(' | '));
  console.log('  answer:', await page.getByTestId('msg-assistant').last().innerText().catch(() => '(none)'));
  await expect(target.locator('#result')).toHaveText('Welcome test@example.com');
});

test(`[${MODEL}] vision: describes what the page looks like from the screenshot`, async ({ openPanel }) => {
  test.skip(!process.env.VISION, 'set VISION=1 with a vision model');
  const { page } = await openPanel(site.url + '/', settings);
  await timed('vision question', () => ask(page, '스크린샷을 보고 이 페이지 배경색이 밝은지 어두운지, 그리고 페이지 맨 위 제목 글자가 무엇인지 말해줘. 한 줄로.'));
  await expect(page.getByTestId('msg-error')).toHaveCount(0);
  const answer = await page.getByTestId('msg-assistant').last().innerText();
  console.log('  answer:', answer);
  expect(answer).toMatch(/밝|흰|하얀|white|light/i);
  expect(answer).toMatch(/Test Shop/i);
});

test(`[${MODEL}] navigates and searches with Enter`, async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/', settings);
  await timed('search', () => ask(page, '"Search page" 링크로 가서 검색창에 macbook 을 입력하고 엔터로 검색해줘. 결과를 알려줘.'));
  const tools = await page.getByTestId('msg-tool').allInnerTexts();
  console.log('  tools:', tools.join(' | '));
  console.log('  answer:', await page.getByTestId('msg-assistant').last().innerText().catch(() => '(none)'));
  await expect(target.locator('#out')).toHaveText('macbook A, macbook B');
});

test(`[${MODEL}] a long request is planned and done step by step`, async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/', settings);
  await timed('long request', () =>
    ask(
      page,
      '다음을 순서대로 해줘.\n1. Email 칸에 test@example.com, Password 칸에 hunter2 를 입력하고 Log in 버튼 누르기\n2. "Search page" 링크로 이동하기\n3. 검색창에 macbook 을 입력하고 엔터로 검색하기\n4. 로그인했을 때 나온 환영 문구와 검색 결과를 알려주기',
      LONG_REQUEST_TIMEOUT_MS,
    ),
  );
  console.log('  plan:', (await page.getByTestId('plan').innerText().catch(() => '(none)')).replace(/\n/g, ' | '));
  console.log('  tools:', (await page.getByTestId('msg-tool').allInnerTexts()).join(' | '));
  const answer = await page.getByTestId('msg-assistant').last().innerText().catch(() => '(none)');
  console.log('  answer:', answer);
  await expect(page.getByTestId('plan')).toBeVisible();
  await expect(target.locator('#out')).toHaveText('macbook A, macbook B');
  // The welcome text was on the first page only: it reaches the answer through the step notes.
  expect(answer).toMatch(/Welcome test@example\.com/);
  expect(answer).toMatch(/macbook A/);
});
