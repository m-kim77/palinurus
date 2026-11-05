/**
 * End-to-end with a real local model through Ollama. Opt-in:
 *   REAL_LLM=1 OLLAMA_MODEL=qwen3:8b npx playwright test real-llm
 */
import { ask, expect, test } from './fixtures';
import { startSite } from './servers';

const MODEL = process.env.OLLAMA_MODEL ?? 'qwen3:8b';
let site: Awaited<ReturnType<typeof startSite>>;

test.skip(!process.env.REAL_LLM, 'set REAL_LLM=1 to run against a local Ollama model');
test.setTimeout(240_000);

test.beforeAll(async () => {
  site = await startSite();
});
test.afterAll(() => site?.close());

const settings = {
  providers: [{ id: 'ollama', name: 'Ollama', kind: 'ollama', baseUrl: 'http://localhost:11434', model: MODEL, numCtx: 16384 }],
  activeProviderId: 'ollama',
  maxSteps: 15,
  autoAttachPage: true,
};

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

test(`[${MODEL}] navigates and searches with Enter`, async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/', settings);
  await timed('search', () => ask(page, '"Search page" 링크로 가서 검색창에 macbook 을 입력하고 엔터로 검색해줘. 결과를 알려줘.'));
  const tools = await page.getByTestId('msg-tool').allInnerTexts();
  console.log('  tools:', tools.join(' | '));
  console.log('  answer:', await page.getByTestId('msg-assistant').last().innerText().catch(() => '(none)'));
  await expect(target.locator('#out')).toHaveText('macbook A, macbook B');
});
