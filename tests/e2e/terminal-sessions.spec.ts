// Several CLI sessions as tabs in the Terminal tab (session screen on), against a fake helper:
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

  await page.getByTestId('tab-terminal').click();
  await expect(page.getByTestId('terminal-tab')).toBeVisible({ timeout: 10_000 });
  await emit({
    kind: 'status', state: 'connected', session: S2, sessions: [S1, S2],
    hello: { type: 'hello', version: '0.1.3', os: 'darwin', session: S2, sessions: [S1, S2], agents: [{ id: 'codex', name: 'Codex', tier: 'full' }, { id: 'claude', name: 'Claude Code', tier: 'full' }] },
  });
  await helper({ type: 'replay', session_id: 's-one', data: b64('ALPHA first session\r\n'), seq: 0, done: true });
  await helper({ type: 'replay', session_id: 's-two', data: b64('BRAVO second session\r\n'), seq: 0, done: true });
  return { page, posted, emit, helper, sentInput, sentOf };
}

test('two sessions: switching replays the right output and each tab keeps its own', async ({ openPanel }) => {
  const { page, helper, posted } = await openTwoSessions(openPanel);
  await expect(page.getByTestId('session-tab-s-one')).toContainText('Codex ①');
  await expect(page.getByTestId('session-tab-s-two')).toContainText('Claude Code ①');
  // The latest started session is shown first.
  await expect(page.getByTestId('session-tab-s-two')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.xterm-rows')).toContainText('BRAVO second session');

  // Output of the other session arrives while this one is shown: it is not drawn here.
  await helper({ type: 'event', session_id: 's-one', event: 'pty_output', data: b64('ALPHA more\r\n') });
  await expect(page.locator('.xterm-rows')).not.toContainText('ALPHA');

  await page.getByTestId('session-tab-s-one').click();
  await expect(page.locator('.xterm-rows')).toContainText('ALPHA first session');
  await expect(page.locator('.xterm-rows')).toContainText('ALPHA more');
  await expect(page.locator('.xterm-rows')).not.toContainText('BRAVO');

  await helper({ type: 'event', session_id: 's-two', event: 'pty_output', data: b64('BRAVO later\r\n') });
  await expect(page.locator('.xterm-rows')).not.toContainText('BRAVO');
  await page.getByTestId('session-tab-s-two').click();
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
  await page.getByTestId('session-tab-s-one').click();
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
  await page.getByTestId('session-tab-s-one').click();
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
  await expect(page.locator('.xterm-rows')).toContainText('BRAVO second session');
  await page.getByTestId('terminal-dismiss-ended').click();
  await expect(page.getByTestId('session-tab-s-two')).toHaveCount(0);
  await expect(page.getByTestId('session-tab-s-one')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.xterm-rows')).toContainText('ALPHA first session');
});

test('the session menu shows this session’s limits (orange and red) and no photo row until a photo is attached', async ({ openPanel }) => {
  const { page, helper, emit, sentOf } = await openTwoSessions(openPanel);
  await helper({ type: 'limits', session_id: 's-two', windows: [{ window: '5h', used_percent: 72 }, { window: 'weekly', used_percent: 97 }] });
  await helper({ type: 'limits', session_id: 's-one', windows: [{ window: '5h', used_percent: 10 }] });
  await page.getByTestId('session-menu-button').click();
  await expect(page.getByTestId('limit-5시간')).toHaveAttribute('data-level', 'low');
  await expect(page.getByTestId('limit-주간')).toHaveAttribute('data-level', 'out');
  await expect(page.getByTestId('session-thinking')).toBeDisabled();
  await expect(page.getByTestId('session-photos')).toHaveCount(0);

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  await page.getByTestId('session-photo-input').setInputFiles({ name: 'dot.png', mimeType: 'image/png', buffer: png });
  await expect.poll(async () => (await sentOf('attach_image')).length).toBe(1);
  const [req] = await sentOf('attach_image');
  expect(req).toMatchObject({ session_id: 's-two', mime: 'image/png' });
  await emit({ kind: 'helper', message: { type: 'image_attached', request_id: req!.request_id, path: '/tmp/palinurus/s-two/dot.png' } });
  await expect(page.getByTestId('session-photos')).toBeVisible();

  // The photo belongs to its session: the other one shows no row.
  await page.getByTestId('session-tab-s-one').click();
  await expect(page.getByTestId('session-photos')).toHaveCount(0);
  await page.getByTestId('session-tab-s-two').click();
  await expect(page.getByTestId('session-photos')).toBeVisible();
  await page.getByTestId('session-photo-remove-/tmp/palinurus/s-two/dot.png').click();
  await expect.poll(async () => (await sentOf('remove_image')).length).toBe(1);
  await expect(page.getByTestId('session-photos')).toHaveCount(0);
});
