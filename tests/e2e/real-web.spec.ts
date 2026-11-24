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

for (const [engine, label] of [
  ['duckduckgo', 'DuckDuckGo'],
  ['bing', 'Bing'],
  ['google', 'Google'],
  ['wikipedia', 'Wikipedia'],
] as const) {
  test(`${label} answers in English and Korean`, async ({ openPanel }) => {
    const { page } = await openPanel(site.url + '/', { ...mockSettings(llm.url), web: { engine } });
    const en = await webTool(page, { query: engine === 'wikipedia' ? 'Google Chrome' : 'chrome extension side panel api' });
    // DuckDuckGo starts showing its bot check to an address after a burst of searches; the
    // tool then answers from the next engine. That fallback is tested in the unit tests.
    test.skip(new RegExp(`Not used: ${label} \\(blocked`).test(en), `${label} is rate-limiting this address right now`);
    expect(en).toContain(`— ${label},`);
    expect(resultUrls(en).length).toBeGreaterThanOrEqual(3);
    const ko = await webTool(page, { query: engine === 'wikipedia' ? '구글 크롬' : '크롬 확장 프로그램 사이드 패널 만들기' });
    // Anonymous Bing often answers longer Korean queries with results for one word; the tool
    // then moves on to the next engine, which is what it should do.
    test.skip(new RegExp(`Not used: ${label} \\(results did not match`).test(ko), `${label} gave unrelated results for the Korean query`);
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
