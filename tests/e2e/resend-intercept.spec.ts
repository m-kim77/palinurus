import type { Page } from '@playwright/test';
import { expect, mockSettings, test } from './fixtures';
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

type Echo = { method: string; query: string; headers: Record<string, string>; body: string; error?: string };

/** Makes the page send a request without waiting for it; `result` reads how it ended. */
async function pageFetch(target: Page, name: string, url: string, init: object = {}) {
  await target.evaluate(
    ([n, u, i]) => {
      (window as unknown as Record<string, unknown>)[n as string] = fetch(u as string, i as RequestInit).then(
        (r) => r.json(),
        (e) => ({ error: String(e) }),
      );
    },
    [name, url, init] as const,
  );
}
const result = (target: Page, name: string) => target.evaluate((n) => (window as unknown as Record<string, Promise<unknown>>)[n], name) as Promise<Echo>;
const settled = (target: Page, name: string) =>
  target.evaluate((n) => Promise.race([(window as unknown as Record<string, Promise<unknown>>)[n].then(
      () => true,
      () => true,
    ), new Promise((r) => setTimeout(() => r(false), 300))]), name);
const lastEcho = () => site.log.filter((r) => r.path === '/api/echo').at(-1)!.headers;

async function openIntercept(page: Page) {
  await page.getByTestId('tab-network').click();
  await page.getByTestId('devtools-intercept').click();
}

test('a recorded request is edited and sent again by the panel, with headers a page cannot set', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/', mockSettings(llm.url));
  await target.evaluate(() => (document.cookie = 'real=browser'));
  await page.getByTestId('tab-network').click();
  await page.getByTestId('net-ai-only').click();
  await page.getByTestId('net-start').click();
  await pageFetch(target, 'first', '/api/echo?n=1', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-From': 'page' }, body: '{"n":1}' });
  await result(target, 'first');

  // From the list into the editor.
  await page.getByTestId('net-row').filter({ hasText: '/api/echo' }).first().click();
  await page.getByTestId('net-resend').click();
  await expect(page.getByTestId('resend-method')).toHaveValue('POST');
  await expect(page.getByTestId('resend-url')).toHaveValue(`${site.url}/api/echo?n=1`);
  await expect(page.getByTestId('resend-body')).toHaveValue('{"n":1}');
  const recorded = await page.getByTestId('resend-headers').inputValue();
  expect(recorded).toContain('X-From: page');
  expect(recorded).not.toMatch(/^Host:/im);

  // Edited: a cookie and a user agent of our own, a header the browser owns, another body.
  await page.getByTestId('resend-url').fill(`${site.url}/api/echo?n=2`);
  await page.getByTestId('resend-headers').fill('Content-Type: application/json\nCookie: who=me\nUser-Agent: Resend-Test/1\nX-Extra: 1\nHost: evil.test');
  await page.getByTestId('resend-body').fill('{"n":2}');
  await page.getByTestId('resend-send').click();
  await expect(page.getByTestId('resend-status')).toContainText('200');
  const echoed: Echo = JSON.parse(await page.getByTestId('resend-response-body').innerText());
  expect(echoed).toMatchObject({ method: 'POST', query: '?n=2', body: '{"n":2}' });
  expect(echoed.headers.cookie).toBe('who=me');
  expect(echoed.headers['user-agent']).toBe('Resend-Test/1');
  expect(echoed.headers['x-extra']).toBe('1');
  expect(echoed.headers.host).toBe(new URL(site.url).host);
  expect(echoed.headers.origin).toBeUndefined();
  expect(echoed.headers.referer).toBeUndefined();
  await expect(page.getByTestId('resend-note')).toContainText('Host');
  await page.getByText(/응답 헤더 \d+개/).click();
  await expect(page.getByTestId('resend-response-headers')).toContainText('x-echo: yes');

  // Without a Cookie line, the browser's own cookie for the site is not sent either.
  await page.getByTestId('resend-headers').fill('X-Extra: 2');
  await page.getByTestId('resend-send').click();
  await expect(page.getByTestId('resend-response-body')).toContainText('"x-extra":"2"');
  expect(lastEcho().cookie).toBeUndefined();
  expect(lastEcho()['user-agent']).not.toBe('Resend-Test/1');

  // The header rule lives for one request only, and the page's own requests never see it.
  expect(await page.evaluate(async () => (await chrome.declarativeNetRequest.getSessionRules()).map((r) => r.id))).not.toContain(3);
  await pageFetch(target, 'again', '/api/echo?n=2', { method: 'POST' });
  expect((await result(target, 'again')).headers.cookie).toBe('real=browser');

  // A redirect is shown, not followed: the headers written here go to the address in the editor only.
  const echoes = () => site.log.filter((r) => r.path === '/api/echo').length;
  const beforeRedirect = echoes();
  await page.getByTestId('resend-method').selectOption('GET');
  await page.getByTestId('resend-url').fill(`${site.url}/redirect?to=${encodeURIComponent('/api/echo?hop=1')}`);
  await page.getByTestId('resend-headers').fill('X-Api-Key: secret');
  await page.getByTestId('resend-send').click();
  await expect(page.getByTestId('resend-status')).toContainText('302');
  await expect(page.getByTestId('resend-redirect-to')).toContainText(`${site.url}/api/echo?hop=1`);
  expect(echoes()).toBe(beforeRedirect);
  await page.getByTestId('resend-use-redirect').click();
  await expect(page.getByTestId('resend-url')).toHaveValue(`${site.url}/api/echo?hop=1`);
  await expect(page.getByTestId('resend-stray')).toHaveCount(0);

  // Login headers recorded on one site are pointed out before they go to another.
  await page.getByTestId('resend-headers').fill('Cookie: who=me\nAccept: */*');
  await page.getByTestId('resend-url').fill(`${llm.url}/models`);
  await expect(page.getByTestId('resend-stray')).toContainText('Cookie');
  await page.getByTestId('resend-url').fill(`${site.url}/api/echo`);
  await expect(page.getByTestId('resend-stray')).toHaveCount(0);

  // Only web addresses, and nothing is sent for a broken header.
  const before = site.log.length;
  await page.getByTestId('resend-url').fill('file:///etc/hosts');
  await page.getByTestId('resend-send').click();
  await expect(page.getByTestId('resend-error')).toContainText('http');
  await page.getByTestId('resend-url').fill(`${site.url}/api/echo`);
  await page.getByTestId('resend-headers').fill('not a header');
  await page.getByTestId('resend-send').click();
  await expect(page.getByTestId('resend-error')).toContainText('not a header');
  expect(site.log.length).toBe(before);

  // The editor survives a look at another tab of the panel.
  await page.getByTestId('tab-chat').click();
  await page.getByTestId('tab-network').click();
  await expect(page.getByTestId('resend-headers')).toHaveValue('not a header');
});

test('interception needs a scope, holds only that site, and each held request is edited, sent or dropped by hand', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/', mockSettings(llm.url));
  const host = new URL(site.url).host;
  await openIntercept(page);

  // No scope, no interception.
  await page.getByTestId('intercept-start').click();
  await expect(page.getByTestId('intercept-error')).toContainText('범위');
  await page.getByTestId('intercept-scope').fill('*');
  await page.getByTestId('intercept-start').click();
  await expect(page.getByTestId('intercept-error')).toContainText('사이트 하나');
  await expect(page.getByTestId('intercept-bar')).toHaveCount(0);
  await pageFetch(target, 'free', '/api/echo?free=1');
  expect((await result(target, 'free')).query).toBe('?free=1');

  await page.getByTestId('intercept-use-page').click();
  await expect(page.getByTestId('intercept-scope')).toHaveValue(host);
  await page.getByTestId('intercept-auto-pass').selectOption('0');
  await page.getByTestId('intercept-start').click();
  await expect(page.getByTestId('intercept-bar')).toContainText(`가로채는 중 · ${host} · 대기 0`);

  // Held until the user decides; the edit is what the server gets.
  await pageFetch(target, 'a', '/api/echo?x=1', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'one' });
  await expect(page.getByTestId('intercept-row')).toHaveCount(1);
  await expect(page.getByTestId('intercept-bar')).toContainText('대기 1');
  expect(await settled(target, 'a')).toBe(false);
  await expect(page.getByTestId('intercept-url')).toHaveValue(`${site.url}/api/echo?x=1`);
  await expect(page.getByTestId('intercept-body')).toHaveValue('one');
  await page.getByTestId('intercept-url').fill(`${site.url}/api/echo?x=2`);
  await page.getByTestId('intercept-headers').fill((await page.getByTestId('intercept-headers').inputValue()) + '\nX-Edited: yes');
  await page.getByTestId('intercept-body').fill('two — 둘');
  await page.getByTestId('intercept-send-edited').click();
  const a = await result(target, 'a');
  expect(a).toMatchObject({ method: 'POST', query: '?x=2', body: 'two — 둘' });
  expect(a.headers['x-edited']).toBe('yes');
  await expect(page.getByTestId('intercept-row')).toHaveCount(0);

  // A broken edit is refused and the request stays held.
  await pageFetch(target, 'b', '/api/echo?b=1');
  await expect(page.getByTestId('intercept-row')).toHaveCount(1);
  await page.getByTestId('intercept-url').fill('javascript:alert(1)');
  await page.getByTestId('intercept-send-edited').click();
  await expect(page.getByTestId('intercept-error')).toContainText('http');
  await expect(page.getByTestId('intercept-row')).toHaveCount(1);
  // Dropped: the page sees the request fail, the server sees nothing.
  const before = site.log.filter((r) => r.path === '/api/echo').length;
  await page.getByTestId('intercept-drop').click();
  expect((await result(target, 'b')).error).toContain('Failed to fetch');
  expect(site.log.filter((r) => r.path === '/api/echo').length).toBe(before);

  // Another site is not held, even with the scope's name in its address.
  await pageFetch(target, 'other', `${llm.url.replace(/\/v1$/, '')}/models?via=${host}`, { mode: 'no-cors' });
  await expect.poll(() => settled(target, 'other')).toBe(true);
  await expect(page.getByTestId('intercept-row')).toHaveCount(0);

  // Several at once; the bar is on every tab of the panel and leads back here.
  await pageFetch(target, 'c', '/api/echo?c=1');
  await pageFetch(target, 'd', '/api/echo?d=1');
  await expect(page.getByTestId('intercept-row')).toHaveCount(2);
  await page.getByTestId('tab-chat').click();
  await expect(page.getByTestId('intercept-bar')).toContainText('대기 2');
  await page.getByTestId('intercept-bar-open').click();
  await expect(page.getByTestId('intercept-row')).toHaveCount(2);
  await page.getByTestId('intercept-send-all').click();
  expect((await result(target, 'c')).query).toBe('?c=1');
  expect((await result(target, 'd')).query).toBe('?d=1');

  // Switching off lets what is waiting through, and nothing is held afterwards.
  await pageFetch(target, 'e', '/api/echo?e=1');
  await expect(page.getByTestId('intercept-row')).toHaveCount(1);
  await page.getByTestId('intercept-bar-stop').click();
  expect((await result(target, 'e')).query).toBe('?e=1');
  await expect(page.getByTestId('intercept-bar')).toHaveCount(0);
  await pageFetch(target, 'f', '/api/echo?f=1');
  expect((await result(target, 'f')).query).toBe('?f=1');
  await expect(page.getByTestId('intercept-start')).toBeVisible();
});

test('a request left waiting goes out unchanged by itself', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/', mockSettings(llm.url));
  await openIntercept(page);
  await page.getByTestId('intercept-use-page').click();
  await page.getByTestId('intercept-auto-pass').selectOption('10');
  await page.getByTestId('intercept-start').click();
  // Holding starts once the debugger answers: a request sent before that goes straight out.
  await expect(page.getByTestId('intercept-bar')).toBeVisible();
  await pageFetch(target, 'slow', '/api/echo?auto=1');
  await expect(page.getByTestId('intercept-row')).toHaveCount(1);
  await expect(page.getByTestId('intercept-row')).toHaveCount(0, { timeout: 15_000 });
  expect((await result(target, 'slow')).query).toBe('?auto=1');
  await expect(page.getByTestId('intercept-queue')).toContainText('저절로 통과 1');
});

test('closing the panel ends interception: what was held goes out and the page works again', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/', mockSettings(llm.url));
  await openIntercept(page);
  await page.getByTestId('intercept-use-page').click();
  await page.getByTestId('intercept-auto-pass').selectOption('0');
  await page.getByTestId('intercept-start').click();
  // Holding starts once the debugger answers: a request sent before that goes straight out.
  await expect(page.getByTestId('intercept-bar')).toBeVisible();
  await pageFetch(target, 'held', '/api/echo?held=1');
  await expect(page.getByTestId('intercept-row')).toHaveCount(1);
  expect(await settled(target, 'held')).toBe(false);

  await page.close();

  expect((await result(target, 'held')).query).toBe('?held=1');
  await pageFetch(target, 'after', '/api/echo?after=1');
  expect((await result(target, 'after')).query).toBe('?after=1');
  await target.reload();
  await expect(target).toHaveTitle('Test Shop Login');
});

test('the debugger leaving the tab ends interception, and it does not come back by itself', async ({ openPanel }) => {
  const { page, target, tabId } = await openPanel(site.url + '/', mockSettings(llm.url));
  await openIntercept(page);
  await page.getByTestId('intercept-use-page').click();
  await page.getByTestId('intercept-start').click();
  await expect(page.getByTestId('intercept-bar')).toBeVisible();
  await pageFetch(target, 'held', '/api/echo?held=1');
  await expect(page.getByTestId('intercept-row')).toHaveCount(1);

  // As the service worker does when another panel closes: the browser does not announce this detach.
  await page.evaluate((id) => chrome.debugger.detach({ tabId: id }), tabId);
  expect((await result(target, 'held')).query).toBe('?held=1');
  await expect(page.getByTestId('intercept-bar')).toHaveCount(0, { timeout: 8000 });
  await pageFetch(target, 'free', '/api/echo?free=1');
  expect((await result(target, 'free')).query).toBe('?free=1');
  await expect(page.getByTestId('intercept-start')).toBeVisible();
  // Why it ended is said on whatever tab of the panel the user is on, until they close it.
  await page.getByTestId('tab-chat').click();
  await expect(page.getByTestId('intercept-ended')).toContainText('연결이 끊겨');
  await page.getByTestId('intercept-ended-close').click();
  await expect(page.getByTestId('intercept-ended')).toHaveCount(0);
});
