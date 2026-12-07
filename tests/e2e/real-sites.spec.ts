/**
 * Real websites + a real model. Opt-in, results are printed as a report.
 *
 *   REAL_SITES=1 npx playwright test real-sites                         # Ollama qwen3:8b
 *   REAL_SITES=1 PROVIDER=openai BASE_URL=http://localhost:8888/v1 API_KEY=sk-unsloth-… MODEL=… npx playwright test real-sites
 *
 * Set REPORT_DIR to save final-page screenshots and conversation dumps.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';

test.skip(!process.env.REAL_SITES, 'set REAL_SITES=1');
test.setTimeout(300_000);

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
      think: !!process.env.THINK,
    },
  ],
  activeProviderId: 'p',
  stepLimit: 15,
  autoAttachPage: true,
  confirmRisky: false, // unattended: nobody is there to press Allow
};
const REPORT_DIR = process.env.REPORT_DIR;
const slug = MODEL.replace(/[^a-z0-9]+/gi, '_');

async function run(panel: Page, target: Page, name: string, prompt: string) {
  const t0 = Date.now();
  await panel.getByTestId('chat-input').fill(prompt);
  await panel.getByTestId('send').click();
  await expect(panel.getByTestId('send')).toBeVisible({ timeout: 280_000 });
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  const tools = (await panel.getByTestId('msg-tool').allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim());
  const answer = await panel.getByTestId('msg-assistant').last().innerText().catch(() => '(no answer)');
  const errors = await panel.getByTestId('msg-error').allInnerTexts();
  const timing = (await panel.locator('.msg.info').allInnerTexts()).find((t) => t.startsWith('⏱')) ?? '';
  console.log(`\n=== ${name} [${MODEL}] ${secs}s, ${tools.length} actions${timing ? ` — ${timing}` : ''}`);
  console.log(`  url:    ${target.url()}`);
  console.log(`  tools:  ${tools.join(' | ') || '(none)'}`);
  console.log(`  answer: ${answer.replace(/\s+/g, ' ').slice(0, 300)}`);
  if (errors.length) console.log(`  ERRORS: ${errors.join(' / ')}`);
  if (REPORT_DIR) {
    mkdirSync(REPORT_DIR, { recursive: true });
    const file = `${REPORT_DIR}/${slug}-${name.replace(/\W+/g, '_')}`;
    await target.screenshot({ path: `${file}.png` }).catch(() => {});
    const history = await panel.evaluate(() => (window as any).__bpHistory ?? []);
    writeFileSync(`${file}.json`, JSON.stringify(history, null, 2));
  }
  return { answer, tools, errors };
}

test('wikipedia: search and answer from the article', async ({ openPanel }) => {
  const { page, target } = await openPanel('https://ko.wikipedia.org/wiki/위키백과:대문', settings);
  const r = await run(page, target, 'wikipedia', '위키백과 검색창에 "대한민국"을 검색해서 문서로 들어간 다음, 수도가 어디인지 알려줘.');
  expect(decodeURIComponent(target.url())).toContain('대한민국');
  expect(r.answer).toContain('서울');
});

test('naver: search from the home page', async ({ openPanel }) => {
  const { page, target } = await openPanel('https://www.naver.com', settings);
  const r = await run(page, target, 'naver', '네이버 검색창에 "서울 날씨"를 입력하고 검색해줘. 검색 결과에 나온 현재 기온을 알려줘.');
  expect(target.url()).toContain('search.naver.com');
  expect(new URL(target.url()).searchParams.get('query')).toBe('서울 날씨');
  expect(r.answer).toMatch(/\d+(\.\d+)?\s*°|도/);
});

test('httpbin: fill a real form (text, radio, checkbox, textarea) and submit', async ({ openPanel }) => {
  const { page, target } = await openPanel('https://httpbin.org/forms/post', settings);
  await run(
    page,
    target,
    'httpbin-form',
    '이 피자 주문 폼을 채워줘. 이름: 홍길동, 전화: 010-1234-5678, 이메일: hong@example.com, 사이즈: Medium, 토핑: Bacon과 Extra Cheese, 요청사항: 문 앞에 두세요. 다 채우면 Submit order 버튼을 눌러줘.',
  );
  const body = await target.locator('body').innerText();
  expect(target.url()).toContain('/post');
  const json = JSON.parse(body);
  expect(json.form).toMatchObject({ custname: '홍길동', custtel: '010-1234-5678', custemail: 'hong@example.com', size: 'medium' });
  expect(json.form.comments).toContain('문 앞에 두세요');
  expect([json.form.topping].flat().sort()).toEqual(['bacon', 'cheese']);

  // The network log should have captured the POST with its form body.
  await page.getByTestId('tab-network').click();
  await page.getByTestId('net-type').selectOption('doc');
  const row = page.getByTestId('net-row').filter({ hasText: 'POST' });
  await expect(row.first()).toBeVisible();
  await row.first().click();
  await expect(page.getByTestId('net-request')).toContainText('custname=');
});

test('hacker news: read a list and open an item', async ({ openPanel }) => {
  const { page, target } = await openPanel('https://news.ycombinator.com', settings);
  const r = await run(page, target, 'hackernews', '1위 글의 제목을 알려주고, 그 글의 댓글(comments) 페이지로 들어가줘.');
  expect(target.url()).toContain('item?id=');
  expect(r.answer.length).toBeGreaterThan(5);
});

test('github: search a repository through the header search box', async ({ openPanel }) => {
  const { page, target } = await openPanel('https://github.com/microsoft', settings);
  const r = await run(page, target, 'github', 'GitHub 검색으로 "playwright" 저장소를 검색해서, 검색 결과 첫 번째 저장소의 이름을 알려줘.');
  // Either GitHub-wide search or the org's repository filter is a valid way to search.
  expect(target.url()).toMatch(/github\.com\/(search\?|microsoft\/playwright|microsoft\?q=playwright)/);
  expect(r.answer.toLowerCase()).toContain('playwright');
});
