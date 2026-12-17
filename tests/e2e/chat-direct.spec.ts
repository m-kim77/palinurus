import type { Locator, Page } from '@playwright/test';
import { expect, mockSettings, test } from './fixtures';
import { makePng, startMockLLM, startSite } from './servers';

// The direct chat of the session screen (session-screen §4.1, §4.3, §5.2, §7, step 2), behind the
// hidden sessionScreen setting: the model divider and the answer header, the usage line, photo
// previews, recent conversations, and instructions sent while a run goes.

let site: Awaited<ReturnType<typeof startSite>>;
let llm: Awaited<ReturnType<typeof startMockLLM>>;
test.beforeAll(async () => {
  site = await startSite();
  llm = await startMockLLM();
});
test.afterAll(async () => {
  await site.close();
  await llm.close();
});

/** The mock server under a public-looking name (the test browser maps it to this computer): an API, not a local server. */
const apiUrl = () => llm.url.replace('127.0.0.1', 'rebind.example.com');

const screenOn = (extra: object = {}) => ({ ...mockSettings(llm.url), sessionScreen: true, ...extra });

async function send(panel: Page | Locator, text: string) {
  await panel.getByTestId('chat-input').fill(text);
  await panel.getByTestId('send').click();
  await expect(panel.getByTestId('send')).toBeVisible({ timeout: 30_000 });
}

test('a model change puts a divider in, the answers name their model, and the next request carries the chat without the old thinking', async ({ openPanel }) => {
  const settings = {
    ...screenOn(),
    providers: [
      { id: 'mock', name: 'Mock', kind: 'openai', baseUrl: apiUrl(), model: 'mock-model' },
      { id: 'local', name: 'Mock Local', kind: 'openai', baseUrl: llm.url, model: 'mock-model' },
    ],
  };
  const { page } = await openPanel(site.url + '/', settings);
  await send(page, 'first question');
  const head = page.getByTestId('msg-model');
  await expect(head).toHaveCount(1);
  await expect(head.first()).toContainText('mock-model');
  await expect(head.first()).toContainText('API');
  await expect(page.getByTestId('model-divider')).toHaveCount(0);

  // Same model again: no divider.
  await send(page, 'second question');
  await expect(page.getByTestId('model-divider')).toHaveCount(0);

  await page.getByTestId('model-select').selectOption('local');
  const before = llm.requests.length;
  await send(page, 'third question');
  const divider = page.getByTestId('model-divider');
  await expect(divider).toHaveCount(1);
  await expect(divider).toHaveText('여기부터 Mock Local · mock-model · 앞 대화를 이어받음');
  // The divider sits between the old answers and the new question.
  const order = await page.getByTestId('messages').locator('[data-testid=msg-user],[data-testid=model-divider],[data-testid=msg-assistant]').evaluateAll((els) => els.map((e) => e.getAttribute('data-testid')));
  expect(order).toEqual(['msg-user', 'msg-assistant', 'msg-user', 'msg-assistant', 'model-divider', 'msg-user', 'msg-assistant']);
  await expect(page.getByTestId('msg-model').last()).toContainText('로컬');
  // The new model got the conversation.
  const sent = JSON.stringify(llm.requests.slice(before)[0].body.messages);
  expect(sent).toContain('first question');
  expect(sent).toContain('second question');

  // The divider is part of the saved chat.
  await page.reload();
  await page.getByTestId('chat-history-btn').click();
  await page.getByTestId('chat-history-item').first().locator('button.history-open').click();
  await expect(page.getByTestId('model-divider')).toHaveCount(1);
});

test('the usage line: an API connection shows this conversation and this month, a local one says free', async ({ openPanel }) => {
  const api = await openPanel(site.url + '/', screenOn({ providers: [{ id: 'mock', name: 'Mock API', kind: 'openai', baseUrl: apiUrl(), model: 'mock-model' }] }));
  await expect(api.page.getByTestId('chat-usage-line')).toHaveText('이 대화 0 토큰 · 이번 달 0 토큰');
  await send(api.page, 'scenario:usage count it');
  // 1000 in + 234 out = 1.2k, both for the chat and for the month.
  await expect(api.page.getByTestId('chat-usage-line')).toHaveText('이 대화 1.2k 토큰 · 이번 달 1.2k 토큰');
  await api.page.getByTestId('chat-usage-line').click();
  await expect(api.page.getByTestId('chat-usage-note')).toContainText('잔액과 요금 한도는 그 서비스의 계정 화면에서 확인하세요');
  await api.page.getByTestId('new-chat').click();
  // A new conversation starts at 0; the month keeps what this browser sent.
  await expect(api.page.getByTestId('chat-usage-line')).toHaveText('이 대화 0 토큰 · 이번 달 1.2k 토큰');
  await api.page.close();

  const local = await openPanel(site.url + '/', screenOn());
  await expect(local.page.getByTestId('chat-usage-line')).toHaveText('로컬 · 무료');
  await expect(local.page.getByTestId('chat-usage-note')).toHaveCount(0);
});

test('with the session screen off there is no divider, header, usage line or instruction button', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', mockSettings(llm.url));
  await send(page, 'scenario:usage hello');
  await expect(page.getByTestId('msg-assistant')).toHaveCount(1);
  await expect(page.getByTestId('msg-model')).toHaveCount(0);
  await expect(page.getByTestId('chat-usage')).toHaveCount(0);
  await page.getByTestId('chat-input').fill('scenario:guide go');
  await page.getByTestId('send').click();
  await expect(page.getByTestId('stop')).toBeVisible();
  await expect(page.getByTestId('guidance-btn')).toHaveCount(0);
  await expect(page.getByTestId('send')).toBeVisible({ timeout: 30_000 });
});

test('photos show as 64px previews, open large, go out with the message and show in the sent bubble', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', screenOn({ providers: [{ id: 'mock', name: 'Mock', kind: 'openai', baseUrl: llm.url, model: 'mock-vision-vl', vision: true }] }));
  const png = (name: string) => ({ name, mimeType: 'image/png', buffer: makePng(40, 30) });
  await page.getByTestId('attach-input').setInputFiles([png('a.png'), png('b.png')]);
  const photos = page.getByTestId('session-photos').locator('img');
  await expect(photos).toHaveCount(2);
  expect((await photos.first().boundingBox())!.width).toBe(64);

  // Open one large, close it, take one out.
  await page.locator('.ss-photo-open').first().click();
  await expect(page.getByTestId('session-photo-big')).toBeVisible();
  await page.getByTestId('session-photo-big').click();
  await expect(page.getByTestId('session-photo-big')).toHaveCount(0);
  await page.getByTestId('session-photo-remove-0').click();
  await expect(photos).toHaveCount(1);

  // Only png, jpeg, webp and gif, and only four at a time.
  await page.getByTestId('attach-input').setInputFiles({ name: 'x.bmp', mimeType: 'image/bmp', buffer: Buffer.from('BM') });
  await expect(page.locator('.attach-error')).toContainText('png, jpeg, webp, gif');
  await expect(photos).toHaveCount(1);
  await page.getByTestId('attach-input').setInputFiles([png('c.png'), png('d.png'), png('e.png'), png('f.png')]);
  await expect(photos).toHaveCount(4);
  await expect(page.locator('.attach-error')).toContainText('4장');

  const before = llm.requests.length;
  await send(page, 'what is in these');
  await expect(page.getByTestId('session-photos')).toHaveCount(0);
  await expect(page.getByTestId('msg-photos').locator('img')).toHaveCount(4);
  const images = llm.requests.slice(before)[0].body.messages.flatMap((m: { content: unknown }) => (Array.isArray(m.content) ? m.content.filter((p: { type: string }) => p.type === 'image_url') : []));
  expect(images.length).toBeGreaterThanOrEqual(4);
  await page.locator('.msg-photo').first().click();
  await expect(page.getByTestId('session-photo-big')).toBeVisible();
});

test('recent conversations are in the ▾ list: an open one goes to its tab, a closed one reopens as a record in a new tab, never twice', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', screenOn());
  await send(page, 'first conversation');
  await page.getByTestId('chat-history-btn').waitFor();
  await expect(page.getByTestId('chat-history-btn')).toContainText('(1)');

  await page.getByTestId('session-add').click();
  await expect(page.getByTestId('chat-view-v2')).toBeVisible();
  await page.getByTestId('session-all').click();
  const recent = page.getByTestId('recent-chats').locator('[data-testid^=recent-chat-]');
  await expect(recent).toHaveCount(1);
  await expect(recent.first()).toContainText('first conversation');
  await expect(recent.first()).toContainText('열림');

  // The conversation is open in v1: choosing it goes there, no new tab.
  await recent.first().click();
  await expect(page.getByTestId('chat-view-v1')).toBeVisible();
  await expect(page.getByTestId('chat-view-v1').getByTestId('msg-user')).toContainText('first conversation');
  await expect(page.locator('[data-testid^=session-tab-]')).toHaveCount(2);

  // v1 starts a new conversation: the first one is now only a record.
  await page.getByTestId('chat-view-v1').getByTestId('new-chat').click();
  await send(page.getByTestId('chat-view-v1'), 'second conversation');
  await page.getByTestId('session-all').click();
  await expect(page.getByTestId('recent-chats').locator('[data-testid^=recent-chat-]')).toHaveCount(2);
  await page.getByTestId('recent-chats').locator('[data-testid^=recent-chat-]', { hasText: 'first conversation' }).click();
  // v2 is empty and was not shown: the record opens in a new third tab, v1 is left alone.
  await expect(page.locator('[data-testid^=session-tab-]')).toHaveCount(3);
  await expect(page.getByTestId('chat-view-v3').getByTestId('msg-user')).toContainText('first conversation');
  await expect(page.getByTestId('chat-view-v1').getByTestId('msg-user')).toContainText('second conversation');

  // Choosing it once more goes to that tab.
  await page.getByTestId('session-all').click();
  await expect(page.getByTestId('recent-chats').locator('[data-testid^=recent-chat-]', { hasText: 'first conversation' })).toContainText('열림');
  await page.getByTestId('recent-chats').locator('[data-testid^=recent-chat-]', { hasText: 'first conversation' }).click();
  await expect(page.locator('[data-testid^=session-tab-]')).toHaveCount(3);
});

test('a message sent while it works is not sent: the notice shows and the draft stays', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', screenOn());
  await page.getByTestId('chat-input').fill('scenario:guide go');
  await page.getByTestId('send').click();
  await expect(page.getByTestId('stop')).toBeVisible();
  await page.getByTestId('chat-input').fill('a follow-up for later');
  await page.getByTestId('chat-input').press('Enter');
  await expect(page.getByTestId('chat-busy-note')).toContainText('현재 작업이 끝나면 보낼 수 있습니다');
  await expect(page.getByTestId('chat-input')).toHaveValue('a follow-up for later');
  await expect(page.getByTestId('msg-user')).toHaveCount(1);
  // When the work ends the notice goes and the draft can be sent as it is.
  await expect(page.getByTestId('send')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('chat-busy-note')).toHaveCount(0);
  await expect(page.getByTestId('chat-input')).toHaveValue('a follow-up for later');
  await page.getByTestId('send').click();
  await expect(page.getByTestId('msg-user')).toHaveCount(2);
});

test('an added instruction waits, then the run takes it up before its next action; the draft and photos stay', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/', screenOn());
  await page.getByTestId('chat-input').fill('scenario:guide go');
  await page.getByTestId('send').click();
  await expect(page.getByTestId('stop')).toBeVisible();
  await page.getByTestId('chat-input').fill('my draft');
  await page.getByTestId('attach-input').setInputFiles({ name: 'a.png', mimeType: 'image/png', buffer: makePng(40, 30) });

  await page.getByTestId('guidance-btn').click();
  await page.getByTestId('guidance-input').fill('모바일 화면도 확인해 줘');
  await page.getByTestId('guidance-add').click();
  const item = page.getByTestId('msg-guidance');
  await expect(item).toContainText('지시 추가');
  await expect(item).toContainText('모바일 화면도 확인해 줘');
  // Until the run takes it up it shows as waiting; then applied, and the model was given it.
  await expect(page.getByTestId('guidance-state')).toHaveText(/대기|반영됨/);
  await expect(page.getByTestId('guidance-state')).toHaveText('반영됨', { timeout: 15_000 });
  await expect(page.getByTestId('msg-assistant').last()).toHaveText('added: 모바일 화면도 확인해 줘', { timeout: 15_000 });
  await expect(page.getByTestId('send')).toBeVisible();
  // The action in progress was not cut short and the next one did not run: fewer scrolls than the script's three.
  expect(await page.locator('[data-testid=msg-tool]').count()).toBeLessThan(3);
  await expect(page.getByTestId('chat-input')).toHaveValue('my draft');
  await expect(page.getByTestId('session-photos').locator('img')).toHaveCount(1);
  void target;
});

test('a changed task voids the question waiting for the user and what was allowed before, and the run goes on with the change', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/', screenOn());
  await page.getByTestId('chat-input').fill('결제해줘 scenario:pay');
  await page.getByTestId('send').click();
  await expect(page.getByTestId('confirm-bar')).toContainText('Pay now');

  await page.getByTestId('guidance-btn').click();
  await page.getByTestId('guidance-input').fill('결제는 하지 말고 가격만 알려 줘');
  await page.getByTestId('guidance-change').click();
  // The question is withdrawn at once; the click was never made, and it is not "declined".
  await expect(page.getByTestId('confirm-bar')).toHaveCount(0);
  await expect(page.getByTestId('guidance-state')).toHaveText('반영됨', { timeout: 15_000 });
  await expect(page.getByTestId('send')).toBeVisible({ timeout: 15_000 });
  await expect(target.locator('#result')).toHaveText('');
  await expect(page.getByText('거부하셔서 그 동작을 하지 않고 멈췄습니다.')).toHaveCount(0);
  const last = JSON.stringify(llm.requests.at(-1)!.body.messages);
  expect(last).toContain('The user CHANGED the task');
  expect(last).toContain('결제는 하지 말고 가격만 알려 줘');
  expect(last).toContain('was withdrawn because the user changed the task');
});

test('an instruction sent as the run ends is not delivered, and is not sent to the next run', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', screenOn());
  await page.getByTestId('chat-input').fill('scenario:guide go');
  await page.getByTestId('send').click();
  await expect(page.getByTestId('stop')).toBeVisible();
  await page.getByTestId('guidance-btn').click();
  await page.getByTestId('guidance-input').fill('너무 늦은 지시');
  await page.getByTestId('stop').click();
  await expect(page.getByTestId('send')).toBeVisible();
  // The sheet closed with the run; its text is not kept for another one.
  await expect(page.getByTestId('guidance-sheet')).toHaveCount(0);
  await expect(page.getByTestId('msg-guidance')).toHaveCount(0);
  const before = llm.requests.length;
  await send(page, 'next request');
  expect(JSON.stringify(llm.requests.slice(before).map((r) => r.body.messages))).not.toContain('너무 늦은 지시');
});
