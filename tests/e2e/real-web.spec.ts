/**
 * web_search against the real internet, from inside the extension (the fetches are Chrome's
 * own, as for a user). The model is the deterministic mock: it calls the tool and echoes the
 * result. Opt-in, and it sends a few generic queries to DuckDuckGo, Bing and Wikipedia:
 *   REAL_WEB=1 npx playwright test real-web
 */
import type { Page } from '@playwright/test';
import { ask, expect, mockSettings, test } from './fixtures';
import { startMockLLM, startSite } from './servers';

test.skip(!process.env.REAL_WEB, 'set REAL_WEB=1');
test.setTimeout(180_000);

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

async function webTool(page: Page, args: object): Promise<string> {
  await ask(page, `scenario:echo-tool tool=web_search args=${JSON.stringify(args)}`);
  const text = (await page.getByTestId('msg-assistant').last().textContent()) ?? '';
  console.log(`\n--- web_search ${JSON.stringify(args)}\n${text.slice(0, 1500)}${text.length > 1500 ? '\n…' : ''}`);
  return text;
}

const resultUrls = (text: string) => [...text.matchAll(/^ {3}(https?:\/\/\S+)$/gm)].map((m) => m[1]);

for (const [engine, label] of [['google', 'Google']] as const) {
  test(`${label} answers in English and Korean`, async ({ openPanel }) => {
    const { page } = await openPanel(site.url + '/', { ...mockSettings(llm.url), web: { engine } });
    const en = await webTool(page, { query: 'chrome extension side panel api' });
    test.skip(new RegExp(`Not used: ${label} \\(blocked|CAPTCHA`, 'i').test(en), `${label} is rate-limiting this address right now`);
    expect(en).toContain(`— ${label},`);
    expect(resultUrls(en).length).toBeGreaterThanOrEqual(3);
    const ko = await webTool(page, { query: '크롬 확장 프로그램 사이드 패널 만들기' });
    expect(ko).toContain(`— ${label},`);
    expect(resultUrls(ko).length).toBeGreaterThanOrEqual(3);
    expect(ko).toMatch(/[가-힣]{4}/);
  });
}

test('reads documentation, Wikipedia and a Naver blog post as text', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  const doc = await webTool(page, { url: 'https://developer.chrome.com/docs/extensions/reference/api/sidePanel' });
  expect(doc).toMatch(/Web page: .*sidePanel/);
  expect(doc).toContain('chrome.sidePanel');

  const wiki = await webTool(page, { url: 'https://ko.wikipedia.org/wiki/구글_크롬' });
  expect(wiki).toContain('# 구글 크롬');
  expect(wiki).not.toMatch(/\[편집\]|원본 편집/);
  expect(wiki).not.toMatch(/\[\d+\]\(https:\/\/ko\.wikipedia\.org\/wiki\/구글_크롬#cite/);

  // Naver blog pages hold the post in an iframe; the reader follows it.
  const found = await webTool(page, { query: 'site:blog.naver.com 크롬 확장 프로그램 추천' });
  const post = resultUrls(found).find((u) => /blog\.naver\.com\/[^/]+\/\d+/.test(u));
  test.skip(!post, 'no Naver blog post in the results today');
  const blog = await webTool(page, { url: post! });
  expect(blog).toMatch(/^URL: https:\/\/blog\.naver\.com\/PostView/m);
  expect(blog.match(/[가-힣]/g)?.length ?? 0).toBeGreaterThan(300);
});

test('follows Chrome\'s http→https upgrade (HSTS) to the page', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  const wiki = await webTool(page, { url: 'http://en.wikipedia.org/wiki/Google_Chrome' });
  expect(wiki).toContain('URL: https://en.wikipedia.org/wiki/Google_Chrome');
  expect(wiki).toContain('# Google Chrome');
});
