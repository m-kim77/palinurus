// Several CLI sessions as tabs of the chat's session row (session screen on, G1), against a fake helper:
// the panel's 'terminal' port is replaced, so what the panel sends can be read and any helper message can be played back.
import type { Page } from '@playwright/test';
import type { ExtToHelperMessage, HelperToExtMessage, PanelToSwMessage, RunningSessionInfo } from '../../src/lib/native/protocol';
import { expect, test } from './fixtures';
import { startSite } from './servers';

let site: Awaited<ReturnType<typeof startSite>>;
test.beforeAll(async () => {
  site = await startSite();
});
test.afterAll(() => site.close());

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const S1: RunningSessionInfo = { session_id: 's-one', workspace_id: 'w1', agent: 'codex', activity: 'busy' };
const S2: RunningSessionInfo = { session_id: 's-two', workspace_id: 'w1', agent: 'claude', activity: 'busy' };

/** Opens the panel with the terminal port faked, two helper sessions running and the session screen on. */
async function openTwoSessions(openPanel: (url: string, settings?: object) => Promise<{ page: Page }>) {
  const { page } = await openPanel(site.url + '/', { terminal: { enabled: true }, sessionScreen: true });
  await page.addInitScript(() => {
    const origConnect = chrome.runtime.connect.bind(chrome.runtime);
    const posted: unknown[] = [];
    const listeners = new Set<(m: unknown) => void>();
    const fakePort = {
      name: 'terminal',
      postMessage: (m: unknown) => void posted.push(m),
      disconnect: () => {},
      onMessage: { addListener: (f: (m: unknown) => void) => listeners.add(f), removeListener: (f: (m: unknown) => void) => listeners.delete(f), hasListener: () => false },
      onDisconnect: { addListener: () => {}, removeListener: () => {}, hasListener: () => false },
    };
    chrome.runtime.connect = ((info?: chrome.runtime.ConnectInfo) =>
      info?.name === 'terminal' ? (fakePort as unknown as chrome.runtime.Port) : origConnect(info as chrome.runtime.ConnectInfo)) as typeof chrome.runtime.connect;
    const copied: string[] = [];
    if (navigator.clipboard) navigator.clipboard.writeText = async (text: string) => void copied.push(text);
    (window as unknown as Record<string, unknown>).__fake = { posted, copied, emit: (m: unknown) => listeners.forEach((f) => f(m)) };
  });
  await page.reload();
  await page.setViewportSize({ width: 420, height: 800 });
  const posted = () => page.evaluate(() => (window as unknown as { __fake: { posted: PanelToSwMessage[] } }).__fake.posted);
  const emit = (message: unknown) => page.evaluate((m) => (window as unknown as { __fake: { emit: (x: unknown) => void } }).__fake.emit(m), message);
  const helper = (message: HelperToExtMessage) => emit({ kind: 'helper', message });
  const sentInput = async (sessionId: string) =>
    (await posted()).flatMap((m) => (m.kind === 'helper' && m.message.type === 'input' && m.message.session_id === sessionId ? [m.message.data] : []));
  const sentOf = async <T extends ExtToHelperMessage['type']>(type: T) =>
    (await posted()).flatMap((m) => (m.kind === 'helper' && m.message.type === type ? [m.message as Extract<ExtToHelperMessage, { type: T }>] : []));

  await emit({
    kind: 'status', state: 'connected', session: S2, sessions: [S1, S2],
    hello: { type: 'hello', version: '0.1.3', os: 'darwin', session: S2, sessions: [S1, S2], agents: [{ id: 'codex', name: 'Codex', tier: 'full' }, { id: 'claude', name: 'Claude Code', tier: 'full' }] },
  });
  // G1: the CLI sessions are tabs of the chat's session row; picking one shows its terminal in the Chat tab.
  await page.getByTestId('session-tab-cli:s-two').click();
  await expect(page.getByTestId('terminal-tab')).toBeVisible({ timeout: 10_000 });
  await helper({ type: 'replay', session_id: 's-one', data: b64('ALPHA first session\r\n'), seq: 0, done: true });
  await helper({ type: 'replay', session_id: 's-two', data: b64('BRAVO second session\r\n'), seq: 0, done: true });
  return { page, posted, emit, helper, sentInput, sentOf };
}

test('two sessions: switching replays the right output and each tab keeps its own', async ({ openPanel }) => {
  const { page, helper, posted } = await openTwoSessions(openPanel);
  await expect(page.getByTestId('session-tab-cli:s-one')).toContainText('Codex ①');
  await expect(page.getByTestId('session-tab-cli:s-two')).toContainText('Claude Code ①');
  // The latest started session is shown first.
  await expect(page.getByTestId('session-tab-cli:s-two')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.xterm-rows')).toContainText('BRAVO second session');

  // Output of the other session arrives while this one is shown: it is not drawn here.
  await helper({ type: 'event', session_id: 's-one', event: 'pty_output', data: b64('ALPHA more\r\n') });
  await expect(page.locator('.xterm-rows')).not.toContainText('ALPHA');

  await page.getByTestId('session-tab-cli:s-one').click();
  await expect(page.locator('.xterm-rows')).toContainText('ALPHA first session');
  await expect(page.locator('.xterm-rows')).toContainText('ALPHA more');
  await expect(page.locator('.xterm-rows')).not.toContainText('BRAVO');

  await helper({ type: 'event', session_id: 's-two', event: 'pty_output', data: b64('BRAVO later\r\n') });
  await expect(page.locator('.xterm-rows')).not.toContainText('BRAVO');
  await page.getByTestId('session-tab-cli:s-two').click();
  await expect(page.locator('.xterm-rows')).toContainText('BRAVO later');
  await expect(page.locator('.xterm-rows')).not.toContainText('ALPHA');

  // Switching is a screen change only.
  const types = (await posted()).flatMap((m) => (m.kind === 'helper' ? [m.message.type] : []));
  expect(types).not.toContain('stop');
  expect(types).not.toContain('start');
});

test('typing goes to the shown session and resize follows the switch', async ({ openPanel }) => {
  const { page, sentInput, sentOf } = await openTwoSessions(openPanel);
  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('two');
  await expect.poll(async () => (await sentInput('s-two')).join('')).toBe('two');
  await page.getByTestId('session-tab-cli:s-one').click();
  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('one');
  await expect.poll(async () => (await sentInput('s-one')).join('')).toBe('one');
  expect((await sentInput('s-two')).join('')).toBe('two');
  await expect.poll(async () => (await sentOf('resize')).some((m) => m.session_id === 's-one')).toBe(true);
});

test('Ctrl+C goes to the CLI exactly once, or copies a selection and goes nowhere', async ({ openPanel }) => {
  const { page, sentInput } = await openTwoSessions(openPanel);
  const textarea = page.locator('.xterm-helper-textarea');

  await textarea.focus();
  await page.keyboard.press('Control+C');
  await expect.poll(async () => (await sentInput('s-two')).filter((d) => d === '\x03').length).toBe(1);
  await page.waitForTimeout(300);
  expect((await sentInput('s-two')).filter((d) => d === '\x03')).toHaveLength(1);
  expect((await sentInput('s-one'))).toEqual([]);

  // With a selected word the key copies and sends nothing.
  const row = (await page.locator('.xterm-rows > div', { hasText: 'BRAVO' }).first().boundingBox())!;
  await page.mouse.dblclick(row.x + 12, row.y + row.height / 2);
  await page.keyboard.press('Control+C');
  await expect.poll(() => page.evaluate(() => (window as unknown as { __fake: { copied: string[] } }).__fake.copied)).toEqual(['BRAVO']);
  await page.waitForTimeout(300);
  expect((await sentInput('s-two')).filter((d) => d === '\x03')).toHaveLength(1);
  // ■ was not used: no Esc was sent either.
  expect((await sentInput('s-two')).filter((d) => d === '\x1b')).toHaveLength(0);
});

test('■ sends one stop key to the shown session, and does not end it', async ({ openPanel }) => {
  const { page, sentInput, sentOf } = await openTwoSessions(openPanel);
  await page.getByTestId('session-tab-cli:s-one').click();
  await page.getByTestId('session-interrupt').click();
  await expect.poll(async () => (await sentInput('s-one')).filter((d) => d === '\x1b').length).toBe(1);
  await page.waitForTimeout(300);
  expect((await sentInput('s-one')).filter((d) => d === '\x1b')).toHaveLength(1);
  expect((await sentInput('s-one')).filter((d) => d === '\x03')).toHaveLength(0);
  expect(await sentInput('s-two')).toEqual([]);
  expect(await sentOf('stop')).toEqual([]);
});

test('ending a session asks first and stops only that session', async ({ openPanel }) => {
  const { page, helper, sentOf } = await openTwoSessions(openPanel);
  await page.getByTestId('session-menu-button').click();
  await page.getByTestId('session-menu-end').click();
  await expect(page.getByTestId('terminal-stop-prompt')).toContainText('실행 중인 작업도 중지됩니다');
  expect(await sentOf('stop')).toEqual([]);
  await page.getByTestId('terminal-stop-cancel').click();
  expect(await sentOf('stop')).toEqual([]);

  await page.getByTestId('session-menu-button').click();
  await page.getByTestId('session-menu-end').click();
  await page.getByTestId('terminal-stop-confirm').click();
  await expect.poll(async () => (await sentOf('stop')).map((m) => m.session_id)).toEqual(['s-two']);
  await helper({ type: 'exit', session_id: 's-two', code: 0, user_stopped: true });
  // The ended tab stays with its last output until the user closes it; the other session keeps running.
  await expect(page.getByTestId('terminal-exited')).toContainText('세션을 끝냈습니다.');
  await expect(page.getByTestId('terminal-exited')).toContainText('읽기 전용');
  await expect(page.getByTestId('terminal-restart')).toBeVisible();
  await expect(page.locator('.xterm-rows')).toContainText('BRAVO second session');
  await page.getByTestId('terminal-dismiss-ended').click();
  await expect(page.getByTestId('session-tab-cli:s-two')).toHaveCount(0);
  await expect(page.getByTestId('session-tab-cli:s-one')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.xterm-rows')).toContainText('ALPHA first session');
});

test('session menu uses panel width and fits narrow and wide panels', async ({ openPanel }) => {
  const { page } = await openTwoSessions(openPanel);
  await page.getByTestId('session-menu-button').click();
  const menu = page.getByTestId('session-menu');
  for (const width of [320, 420, 980]) {
    await page.setViewportSize({ width, height: 720 });
    await expect(menu).toBeVisible();
    const bounds = await menu.evaluate((el) => {
      const { width, left, right } = el.getBoundingClientRect();
      return { width, left, right, overflow: el.scrollWidth - el.clientWidth };
    });
    expect(bounds.width).toBe(Math.min(width - 16, 320));
    expect(bounds.left).toBeGreaterThanOrEqual(0);
    expect(bounds.right).toBeLessThanOrEqual(width);
    expect(bounds.overflow).toBe(0);
  }
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
});

test('the session menu shows this session’s limits (orange and red) and no photo row until a photo is attached', async ({ openPanel }) => {
  const { page, helper, emit, sentOf } = await openTwoSessions(openPanel);
  await helper({ type: 'limits', session_id: 's-two', windows: [{ window: '5h', used_percent: 72 }, { window: 'weekly', used_percent: 97 }] });
  await helper({ type: 'limits', session_id: 's-one', windows: [{ window: '5h', used_percent: 10 }] });
  await page.getByTestId('session-menu-button').click();
  await expect(page.getByTestId('limit-5시간')).toHaveAttribute('data-level', 'low');
  await expect(page.getByTestId('limit-주간')).toHaveAttribute('data-level', 'out');
  await expect(page.getByTestId('session-thinking')).toBeEnabled();
  await expect(page.getByTestId('session-photos')).toHaveCount(0);

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  await page.getByTestId('session-photo-input').setInputFiles({ name: 'dot.png', mimeType: 'image/png', buffer: png });
  await expect.poll(async () => (await sentOf('attach_image')).length).toBe(1);
  const [req] = await sentOf('attach_image');
  expect(req).toMatchObject({ session_id: 's-two', mime: 'image/png' });
  await emit({ kind: 'helper', message: { type: 'image_attached', request_id: req!.request_id, path: '/tmp/palinurus/s-two/dot.png' } });
  await expect(page.getByTestId('session-photos')).toBeVisible();

  // The photo belongs to its session: the other one shows no row.
  await page.getByTestId('session-tab-cli:s-one').click();
  await expect(page.getByTestId('session-photos')).toHaveCount(0);
  await page.getByTestId('session-tab-cli:s-two').click();
  await expect(page.getByTestId('session-photos')).toBeVisible();
  await page.getByTestId('session-photo-remove-/tmp/palinurus/s-two/dot.png').click();
  await expect.poll(async () => (await sentOf('remove_image')).length).toBe(1);
  await expect(page.getByTestId('session-photos')).toHaveCount(0);
});

test('CLI conversation isolates drafts, sends once and preserves the live terminal', async ({ openPanel }) => {
  const { page, helper, emit, sentOf, sentInput } = await openTwoSessions(openPanel);
  await expect(page.getByTestId('cli-chat')).toHaveText('대화 입력');
  const sessions = [S1, S2].map((s) => ({ ...s, protection: { status: 'green', reasons: [], needs_confirm: false } }));
  await emit({ kind: 'status', state: 'connected', sessions, session: sessions[1],
    hello: { type: 'hello', conversation: true, version: '0.1.3', os: 'darwin', sessions, session: sessions[1], agents: [] } });
  const reply = async (id: string, text: string, busy: boolean) => {
    await expect.poll(async () => (await sentOf('read_conversation')).at(-1)?.session_id).toBe(id);
    const request = (await sentOf('read_conversation')).at(-1)!;
    await helper({type:'conversation', session_id:id, request_id:request.request_id, available:true, busy, messages:[{role:'assistant',text}]});
  };
  await page.getByTestId('cli-chat').click();
  await reply(S2.session_id, '두 번째 답변', true);
  const draft = page.getByTestId('cli-draft');
  await draft.fill('다음 질문');
  await draft.press('Enter');
  expect(await sentInput(S2.session_id)).toEqual([]);
  const stop = page.getByTestId('cli-conversation').getByRole('button', { name: '작업 중단' });
  await stop.click();
  await expect(stop).toBeDisabled();
  expect(await sentInput(S2.session_id)).toEqual(['\x1b']);
  await page.getByTestId('session-tab-cli:s-one').click();
  await page.getByTestId('cli-chat').click();
  await reply(S1.session_id, '첫 번째 답변', false);
  await expect(draft).toHaveValue('');
  await expect(page.getByTestId('cli-conversation')).not.toContainText('두 번째 답변');
  await draft.fill('첫 질문');
  await draft.press('Enter');
  await draft.press('Enter');
  expect(await sentInput(S1.session_id)).toEqual(['\x1b[200~첫 질문\x1b[201~\r']);
  await page.getByTestId('session-tab-cli:s-two').click();
  await expect(draft).toHaveValue('다음 질문');
  await page.getByTestId('cli-raw').click();
  await expect(page.locator('.xterm-rows')).toContainText('BRAVO');
});

test('a confirmed CLI request appears once in the narrow chat view with a formatted reply', async ({ openPanel }) => {
  const { page, helper, emit, sentOf } = await openTwoSessions(openPanel);
  const session = { ...S1, activity: 'idle', protection: { status: 'green', reasons: [], needs_confirm: false } };
  await emit({ kind: 'status', state: 'connected', sessions: [session], session,
    hello: { type: 'hello', conversation: true, version: '0.1.3', os: 'darwin', sessions: [session], session,
      agents: [{ id: 'codex', name: 'Codex', tier: 'full' }] } });
  await page.getByTestId('cli-chat').click();
  await helper({ type: 'workspaces', workspaces: [{ workspace_id: 'w1', mode: 'assistant', name: '주문 관리', last_used: '2026-12-18T00:00:00Z' }] });
  const request = async (count: number) => {
    await expect.poll(async () => (await sentOf('read_conversation')).length).toBeGreaterThanOrEqual(count);
    return (await sentOf('read_conversation')).at(-1)!.request_id;
  };
  const base = { type: 'conversation' as const, session_id: session.session_id, available: true, busy: false };
  await helper({ ...base, request_id: await request(1), messages: [] });
  const question = '열어 둔 탭에서 배송 일정을 정리해 줘.';
  const draft = page.getByTestId('cli-draft');
  await draft.fill(question);
  await draft.press('Enter');
  await helper({ ...base, request_id: await request(2), messages: [
    { role: 'user', text: question },
    { role: 'assistant', text: '주문 3건 중 2건은 오늘 도착해요.\n\n**오늘 도착**\n- 키보드 · 오후 2~4시\n- 마우스 · 오후 5~7시\n\n**내일 도착**\n- 모니터 받침대 · 시간 미정' },
  ] });
  const chat = page.getByTestId('cli-conversation');
  await expect(chat.locator('.cli-user')).toHaveCount(1);
  await expect(chat.locator('article li')).toHaveCount(3);
  await expect(chat.getByRole('button', { name: '보내기' })).toBeVisible();
  expect(await chat.evaluate((el) => el.scrollWidth <= el.clientWidth && el.clientHeight > 200)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('terminal-chat.png') });
});

for (const agent of ['agy', 'opencode']) {
  test(agent + ' keeps the live terminal and sends only to this session', async ({ openPanel }) => {
    const { page, emit, sentInput, sentOf } = await openTwoSessions(openPanel);
    const session = { ...S2, agent };
    const sessions = [S1, session];
    await emit({ kind: 'status', state: 'connected', session, sessions,
      hello: { type: 'hello', conversation: true, version: '0.1.3', os: 'darwin', session, sessions, agents: [] } });
    await page.getByTestId('cli-chat').click();
    await expect(page.locator('.xterm-rows')).toBeVisible();
    const draft = page.getByTestId('cli-draft');
    await draft.fill('요약해 줘');
    await draft.press('Enter');
    await expect.poll(() => sentInput(S2.session_id)).toEqual(['\x1b[200~요약해 줘\x1b[201~\r']);
    expect(await sentInput(S1.session_id)).toEqual([]);
    expect(await sentOf('read_conversation')).toEqual([]);
    await page.getByTestId('cli-raw').click();
    await page.keyboard.type('x');
    await expect.poll(async () => (await sentInput(S2.session_id)).at(-1)).toBe('x');
  });
}
