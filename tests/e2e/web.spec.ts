import { ask, expect, mockSettings, test } from './fixtures';
import { startMockLLM, startSite, startWebSite } from './servers';

let site: Awaited<ReturnType<typeof startSite>>;
let web: Awaited<ReturnType<typeof startWebSite>>;
let llm: Awaited<ReturnType<typeof startMockLLM>>;

test.beforeAll(async () => {
  site = await startSite();
  web = await startWebSite();
  llm = await startMockLLM();
});
test.afterAll(() => {
  site.close();
  web.close();
  llm.close();
});
test.beforeEach(() => {
  llm.requests.length = 0;
  web.log.length = 0;
});

const settingsWithWeb = () => mockSettings(llm.url, {});
const webSettings = (extra: object = {}) => ({ ...settingsWithWeb(), web: { engine: 'searxng', searxngUrl: web.url, allowHosts: 'news.test', ...extra } });
const toolNames = (r: any) => (r.body.tools ?? []).map((t: any) => t.function.name);

test('web_search finds pages, reads them as text (EUC-KR too) and shows the sources', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/', webSettings());
  await ask(page, '브라우저 파일럿 2.0 소식 찾아줘 scenario:web');

  await expect(page.getByTestId('msg-assistant').last()).toContainText('web ok');
  // The tab stayed where it was.
  expect(target.url()).toBe(site.url + '/');
  // SearXNG JSON first; then the two pages, read without the page's cookies.
  expect(web.log[0]).toMatch(/^127\.0\.0\.1:\d+\/search\?q=browser%20pilot%20release&language=all&safesearch=1&format=json$/);
  expect(web.log.slice(1)).toEqual([`news.test:${web.port}/article`, `news.test:${web.port}/euckr`]);

  const tools = page.getByTestId('msg-tool');
  await expect(tools.nth(0)).toContainText('웹 검색 "browser pilot release"');
  await expect(tools.nth(1)).toContainText(`웹 페이지 읽기 news.test:${web.port}/article`);
  // The search's sources are links the user can open.
  const links = tools.nth(0).getByTestId('sources').getByRole('link');
  await expect(links).toHaveCount(2);
  await expect(links.first()).toHaveText('Browser Pilot 2.0 released');
  await expect(links.first()).toHaveAttribute('href', `http://news.test:${web.port}/article`);
  await expect(links.first()).toHaveAttribute('target', '_blank');
  await expect(tools.nth(0).getByTestId('sources')).toContainText('2026-11-20');

  // The URL in the answer is a link, without the Korean particle stuck to it.
  const answerLink = page.getByTestId('msg-assistant').last().getByRole('link');
  await expect(answerLink).toHaveAttribute('href', `http://news.test:${web.port}/article`);
  await expect(answerLink).toHaveText(`http://news.test:${web.port}/article`);

  // The model got the tool and was told how to use it.
  const first = llm.requests[0];
  expect(toolNames(first)).toContain('web_search');
  expect(String(first.body.messages[0].content)).toContain('web_search looks things up');
  expect(String(first.body.messages[0].content)).toMatch(/Today is \d{4}-\d{2}-\d{2}/);
});

test('Google is searched in a background tab that closes again', async ({ openPanel, context }) => {
  const { page, target } = await openPanel(site.url + '/', { ...settingsWithWeb(), web: { engine: 'google', googleUrl: `http://google.test:${web.port}/g` } });
  await ask(page, `scenario:echo-tool tool=web_search args=${JSON.stringify({ query: 'browser pilot 2.0' })}`);
  const answer = page.getByTestId('msg-assistant').last();
  await expect(answer).toContainText('Web search "browser pilot 2.0" — Google, 1 result:');
  await expect(answer).toContainText(`http://news.test:${web.port}/article`);
  expect(web.log).toContain(`google.test:${web.port}/g/search?q=browser%20pilot%202.0`);
  // The tab the user was on stayed in front, and the search tab is gone.
  expect(await target.evaluate(() => document.visibilityState)).toBe('visible');
  await expect.poll(() => context.pages().filter((p) => p.url().includes('google.test')).length).toBe(0);
});

test('local addresses are refused', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', webSettings());
  await ask(page, `scenario:web-local url=${site.url}/`);
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('local refused');
  await expect(page.getByTestId('msg-tool').first()).toHaveAttribute('data-status', 'error');
});

test('a public name that resolves to this machine, and a redirect to it, are not read', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', webSettings());
  const read = async (url: string) => {
    await ask(page, `scenario:echo-tool tool=web_search args=${JSON.stringify({ url })}`);
    return (await page.getByTestId('msg-assistant').last().textContent()) ?? '';
  };
  // Chrome connected to 127.0.0.1: refused in the same words as a failed connection.
  expect(await read(`http://rebind.example.com:${web.port}/article`)).toBe(`Could not read http://rebind.example.com:${web.port}/article: Could not connect to rebind.example.com:${web.port}.`);
  expect(web.log).toContain(`rebind.example.com:${web.port}/article`); // it was requested, but not returned
  // An allowed host redirecting to a local address: that hop is never requested.
  web.log.length = 0;
  expect(await read(`http://news.test:${web.port}/to-local?to=${encodeURIComponent(`http://127.0.0.1:${web.port}/secret`)}`)).toContain(`127.0.0.1:${web.port} is a local or private network address`);
  expect(web.log).toEqual([`news.test:${web.port}/to-local?to=${encodeURIComponent(`http://127.0.0.1:${web.port}/secret`)}`]);
  // Redirects between public pages are followed.
  expect(await read(`http://news.test:${web.port}/to-local?to=${encodeURIComponent(`http://news.test:${web.port}/article`)}`)).toContain(`URL: http://news.test:${web.port}/article`);
});

test('the 🌐 button turns web search off and on', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', webSettings());
  const toggle = page.getByTestId('web-toggle');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await ask(page, 'hello');
  expect(toolNames(llm.requests[0])).not.toContain('web_search');
  expect(String(llm.requests[0].body.messages[0].content)).not.toContain('web_search');
  const stored = await page.evaluate(async () => (await chrome.storage.local.get('settings')).settings.web);
  expect(stored).toMatchObject({ enabled: false, engine: 'searxng' });

  // Settings shows the same switch, and its options only while it is on.
  await page.getByTestId('tab-settings').click();
  const section = page.getByTestId('web-settings');
  await expect(section.getByTestId('web-enabled')).not.toBeChecked();
  await expect(section.getByTestId('web-engine')).toHaveCount(0);
  await section.getByTestId('web-enabled').check();
  await expect(section.getByTestId('web-engine')).toHaveValue('searxng');
  await expect(section.getByTestId('web-searxng')).toHaveValue(web.url);
  await section.getByTestId('web-blocked').fill('example.com\nspam.example');
  await section.getByTestId('web-engine').focus(); // blur saves
  await expect.poll(async () => page.evaluate(async () => (await chrome.storage.local.get('settings')).settings.web)).toMatchObject({ enabled: true, blocked: 'example.com\nspam.example' });
  await section.getByTestId('web-engine').selectOption('brave');
  await expect(section.getByTestId('web-brave-key')).toBeVisible();

  await page.getByTestId('tab-chat').click();
  await expect(page.getByTestId('web-toggle')).toHaveAttribute('aria-pressed', 'true');
});

test('on by default, with the auto engine', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', settingsWithWeb());
  await expect(page.getByTestId('web-toggle')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('tab-settings').click();
  await expect(page.getByTestId('web-engine')).toHaveValue('auto');
  await expect(page.getByTestId('web-region')).toHaveValue('auto');
});
