// The ＋ menu and the first-start screen (ws4-plan D4), behind sessionScreen, against a fake helper:
// the panel's 'terminal' port is replaced, so what the panel sends can be read and helper messages can be played back.
import type { Page } from '@playwright/test';
import type { ExtToHelperMessage, HelperToExtMessage, PanelToSwMessage, RunningSessionInfo } from '../../src/lib/native/protocol';
import { expect, mockSettings, test } from './fixtures';
import { startMockLLM, startSite } from './servers';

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

const AGENTS = [{ id: 'codex', name: 'Codex', tier: 'full' }, { id: 'claude', name: 'Claude Code', tier: 'full' }];
const codexSession = (n: number): RunningSessionInfo => ({ session_id: `s-${n}`, workspace_id: 'w1', agent: 'codex', activity: 'idle' });

/** Opens the panel (two model connections, terminal on, session screen on) with the terminal port faked. */
async function open(openPanel: (url: string, settings?: object) => Promise<{ page: Page }>, more: object = {}) {
  const base = mockSettings(llm.url);
  const second = { ...base.providers[0], id: 'mock2', name: 'Second' };
  const { page } = await openPanel(site.url + '/', { ...base, providers: [...base.providers, second], terminal: { enabled: true }, sessionScreen: true, ...more });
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
    (window as unknown as Record<string, unknown>).__fake = { posted, emit: (m: unknown) => listeners.forEach((f) => f(m)) };
  });
  await page.reload();
  await page.setViewportSize({ width: 420, height: 800 });
  const emit = (message: unknown) => page.evaluate((m) => (window as unknown as { __fake: { emit: (x: unknown) => void } }).__fake.emit(m), message);
  const sentOf = async <T extends ExtToHelperMessage['type']>(type: T) =>
    (await page.evaluate(() => (window as unknown as { __fake: { posted: PanelToSwMessage[] } }).__fake.posted)).flatMap((m) =>
      m.kind === 'helper' && m.message.type === type ? [m.message as Extract<ExtToHelperMessage, { type: T }>] : [],
    );
  const connect = (sessions: RunningSessionInfo[] = []) =>
    emit({
      kind: 'status', state: 'connected', session: sessions.at(-1) ?? null, sessions,
      hello: { type: 'hello', version: '0.1.3', os: 'darwin', session: sessions.at(-1), sessions, agents: AGENTS },
    });
  const helper = (message: HelperToExtMessage) => emit({ kind: 'helper', message });
  return { page, emit, sentOf, connect, helper };
}

test('starting with only a CLI creates no chat tab', async ({ openPanel }) => {
  const { page, connect, sentOf } = await open(openPanel);
  await connect();
  await expect(page.getByTestId('first-start')).toBeVisible();
  await expect(page.getByTestId('chat-view-switcher')).toHaveCount(0);

  await page.getByTestId('new-cli-default:codex').click();
  // Only the start form opens: nothing runs until the user starts, and no conversation tab exists.
  await expect(page.getByTestId('terminal-setup')).toBeVisible();
  expect(await sentOf('start')).toEqual([]);
  await page.getByTestId('terminal-workspace-select').selectOption({ index: 0 }).catch(() => undefined);

  // G1: the start form is in the Chat tab, in the first-start screen's place, on the picked CLI's own new-session tab;
  // the empty conversation is still no tab.
  await expect(page.getByTestId('first-start')).toHaveCount(0);
  await expect(page.getByTestId('session-tab-new-cli:d1')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-testid^="session-tab-v"]')).toHaveCount(0);

  // A model picked from ＋ then opens that first conversation, not a second one.
  await page.getByTestId('chat-view-switcher').getByTestId('session-add').click();
  await page.getByTestId('chat-view-switcher').getByTestId('new-model-mock').click();
  await expect(page.getByTestId('session-tab-v1')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('session-tab-v2')).toHaveCount(0);
  await expect(page.getByTestId('chat-view-v1')).toBeVisible();
});

test('a model picked on the first-start screen opens the conversation, and the ＋ menu then adds a tab', async ({ openPanel }) => {
  const { page, connect } = await open(openPanel);
  await connect();
  await page.getByTestId('new-model-mock').click();
  await expect(page.getByTestId('first-start')).toHaveCount(0);
  await expect(page.getByTestId('session-tab-v1')).toBeVisible();
  const row = page.getByTestId('chat-view-switcher');
  await row.getByTestId('session-add').click();
  await expect(row.getByTestId('new-model-mock2')).toBeVisible();
  await expect(row.getByTestId('new-cli-default:claude')).toBeVisible();
  await row.getByTestId('new-model-mock2').click();
  await expect(page.getByTestId('session-tab-v2')).toBeVisible();
});

test('candidates with the helper off: models only, and no first-start screen', async ({ openPanel }) => {
  const { page } = await open(openPanel);
  await expect(page.getByTestId('first-start')).toHaveCount(0);
  await expect(page.getByTestId('session-tab-v1')).toBeVisible();
  await page.getByTestId('session-add').click();
  await expect(page.getByTestId('new-model-mock2')).toBeVisible();
  await expect(page.locator('[data-testid^="new-cli-"]')).toHaveCount(0);
});

test('a CLI that is not installed is not offered', async ({ openPanel }) => {
  const { page, emit } = await open(openPanel);
  await emit({
    kind: 'status', state: 'connected', session: null, sessions: [],
    hello: { type: 'hello', version: '0.1.3', os: 'darwin', agents: [AGENTS[0]] },
  });
  await expect(page.getByTestId('new-cli-default:codex')).toBeVisible();
  await expect(page.getByTestId('new-cli-default:claude')).toHaveCount(0);
});

test('a sixth tab on one account is blocked in the ＋ menu', async ({ openPanel }) => {
  const sessions = [1, 2, 3, 4, 5].map(codexSession);
  const { page, connect, sentOf } = await open(openPanel);
  await connect(sessions);
  await expect(page.getByTestId('session-tab-cli:s-5')).toBeVisible();
  await page.getByTestId('session-tab-cli:s-5').click();
  const strip = page.getByTestId('chat-view-switcher');
  await strip.getByTestId('session-add').click();
  const codex = strip.getByTestId('new-cli-default:codex');
  await expect(codex).toHaveAttribute('aria-disabled', 'true');
  await expect(codex).toContainText('이 계정은 5개까지 열 수 있습니다');
  await codex.click({ force: true });
  await expect(page.getByTestId('terminal-start')).toHaveCount(0);
  expect(await sentOf('start')).toEqual([]);
  // Another CLI's account is not affected.
  await expect(strip.getByTestId('new-cli-default:claude')).not.toHaveAttribute('aria-disabled', 'true');
});

test('every start carries the account folders, and the thinking depth when one is chosen', async ({ openPanel }) => {
  const accounts = [{ id: 'codex2', cli: 'codex', name: 'codex2', env: { CODEX_HOME: '/Users/me/.codex-second' } }];
  const { page, connect, helper, sentOf } = await open(openPanel, { accounts });
  await connect();
  await helper({ type: 'workspaces', workspaces: [{ workspace_id: 'w1', mode: 'developer', name: 'Project', last_used: '2026-12-14T00:00:00Z' }], done: true });
  await page.getByTestId('first-start').locator('summary').click();
  await page.getByTestId('first-start').getByTestId('new-cli-codex2').click();
  await expect(page.getByTestId('terminal-setup')).toBeVisible();
  // The account was picked in ＋: the tab names it rather than asking again.
  await expect(page.getByTestId('terminal-fixed-agent')).toHaveText('Codex · codex2');
  await expect(page.getByTestId('terminal-account-select')).toHaveCount(0);
  await page.getByTestId('terminal-start-options').click();
  await page.getByTestId('terminal-effort-select').selectOption('high');
  await page.getByTestId('terminal-start').click();
  await expect.poll(async () => (await sentOf('start')).length).toBe(1);
  const [start] = await sentOf('start');
  expect(start).toMatchObject({ agent: 'codex', profile_env: { CODEX_HOME: '/Users/me/.codex-second' }, account_folders: ['/Users/me/.codex-second'], effort: 'high' });
});

test('a CLI picked in ＋ opens its own tab with the start form; the running session keeps its tab and its screen', async ({ openPanel }) => {
  const { page, connect, helper, sentOf } = await open(openPanel);
  await connect([codexSession(1)]);
  await helper({ type: 'workspaces', workspaces: [{ workspace_id: 'w1', mode: 'developer', name: 'Project', last_used: '2026-12-14T00:00:00Z' }], done: true });
  await page.getByTestId('session-tab-cli:s-1').click();
  await expect(page.getByTestId('session-line')).toBeVisible();

  const strip = page.getByTestId('chat-view-switcher');
  await strip.getByTestId('session-add').click();
  await strip.getByTestId('new-cli-default:claude').click();

  // Its own tab, selected, with only the start form: the running Codex session's line and terminal are out of sight, not ended.
  const draft = page.getByTestId('session-tab-new-cli:d1');
  await expect(draft).toHaveAttribute('aria-selected', 'true');
  await expect(draft).toContainText('Claude Code');
  await expect(page.getByTestId('session-tab-cli:s-1')).toHaveAttribute('aria-selected', 'false');
  await expect(page.getByTestId('terminal-setup')).toBeVisible();
  await expect(page.getByTestId('session-line')).toHaveCount(0);
  expect(await sentOf('stop')).toEqual([]);
  expect(await sentOf('start')).toEqual([]);

  // Back on Codex: its screen as it was; the new-session tab stays until it starts or is closed.
  await page.getByTestId('session-tab-cli:s-1').click();
  await expect(page.getByTestId('session-line')).toBeVisible();
  await expect(page.getByTestId('terminal-setup')).toHaveCount(0);
  await expect(draft).toHaveAttribute('aria-selected', 'false');

  // A running session has no ✕; the new-session tab's ✕ shows on hover and takes it away, starting and stopping nothing.
  await page.getByTestId('session-tab-cell-cli:s-1').hover();
  await expect(page.getByTestId('session-tab-close-cli:s-1')).toHaveCount(0);
  await page.getByTestId('session-tab-cell-new-cli:d1').hover();
  await page.getByTestId('session-tab-close-new-cli:d1').click();
  await expect(draft).toHaveCount(0);
  await expect(page.getByTestId('session-tab-cli:s-1')).toBeVisible();
  expect(await sentOf('stop')).toEqual([]);
  expect(await sentOf('start')).toEqual([]);
});

test('starting from the new-session tab sends one start for the picked CLI, and the tab gives way', async ({ openPanel }) => {
  const { page, connect, helper, sentOf } = await open(openPanel);
  await connect([codexSession(1)]);
  await helper({ type: 'workspaces', workspaces: [{ workspace_id: 'w1', mode: 'developer', name: 'Project', last_used: '2026-12-14T00:00:00Z' }], done: true });
  const strip = page.getByTestId('chat-view-switcher');
  await strip.getByTestId('session-add').click();
  await strip.getByTestId('new-cli-default:claude').click();
  await expect(page.getByTestId('terminal-setup')).toBeVisible();
  await page.getByTestId('terminal-start').click();
  await expect.poll(async () => (await sentOf('start')).length).toBe(1);
  expect((await sentOf('start'))[0]).toMatchObject({ agent: 'claude' });
  // The tab stays on show until the helper says the session runs; only then does it give way to the session's own tab.
  await expect(page.getByTestId('session-tab-new-cli:d1')).toHaveAttribute('aria-selected', 'true');
  await helper({ type: 'started', session_id: 's-2', workspace_id: 'w1', agent: 'claude' });
  await expect(page.getByTestId('session-tab-new-cli:d1')).toHaveCount(0);
  await expect(page.getByTestId('session-tab-cli:s-2')).toBeVisible();
  await expect(page.getByTestId('session-tab-cli:s-1')).toBeVisible();
  expect(await sentOf('stop')).toEqual([]);
});

test('each CLI picked in ＋ is its own tab; a partial-protection prompt stays on the tab that asked, and the others keep their own form', async ({ openPanel }) => {
  const { page, connect, helper, sentOf } = await open(openPanel);
  await connect([codexSession(1)]);
  await helper({ type: 'workspaces', workspaces: [{ workspace_id: 'w1', mode: 'developer', name: 'Project', last_used: '2026-12-14T00:00:00Z' }], done: true });
  const strip = page.getByTestId('chat-view-switcher');
  const pickInPlus = async (cli: string) => {
    await strip.getByTestId('session-add').click();
    await strip.getByTestId(`new-cli-default:${cli}`).click();
  };
  const agent = page.getByTestId('terminal-fixed-agent');

  // A Codex tab, not started; ＋ → Claude Code opens a second tab and leaves the Codex one as it was.
  await pickInPlus('codex');
  await expect(agent).toHaveText('Codex');
  await pickInPlus('claude');
  await expect(page.getByTestId('session-tab-new-cli:d1')).toContainText('Codex');
  await expect(page.getByTestId('session-tab-new-cli:d2')).toHaveAttribute('aria-selected', 'true');
  await expect(agent).toHaveText('Claude Code');

  // Claude Code's start is refused as partly protected: the prompt is on its tab, which stays on show in the row.
  await page.getByTestId('terminal-start').click();
  await expect.poll(async () => (await sentOf('start')).length).toBe(1);
  await helper({ type: 'error', code: 'protection_needs_confirm', message: 'x', protection: { status: 'orange', reasons: ['내 MCP 서버는 보호 밖에서 실행됩니다'], needs_confirm: true } });
  const prompt = page.getByTestId('protection-prompt');
  await expect(prompt).toBeVisible();
  await expect(page.getByTestId('protection-prompt-risk')).toContainText('내 MCP 서버는 보호 밖에서 실행됩니다');
  await expect(page.getByTestId('session-tab-new-cli:d2')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('session-tab-cli:s-1')).toBeVisible();

  // ＋ → another CLI while the prompt is open: a fresh tab with its own form, without Claude's warning or its start button.
  await pickInPlus('codex');
  await expect(page.getByTestId('session-tab-new-cli:d3')).toHaveAttribute('aria-selected', 'true');
  await expect(prompt).toHaveCount(0);
  await expect(page.getByTestId('protection-confirm')).toHaveCount(0);
  await expect(agent).toHaveText('Codex');
  await page.getByTestId('session-tab-new-cli:d1').click();
  await expect(agent).toHaveText('Codex');
  await expect(prompt).toHaveCount(0);

  // Back on Claude's tab the prompt is as it was; only the user's click starts it, with the partial confirmation.
  await page.getByTestId('session-tab-new-cli:d2').click();
  await expect(prompt).toBeVisible();
  expect(await sentOf('start')).toHaveLength(1);
  await page.getByTestId('protection-confirm').click();
  await expect.poll(async () => (await sentOf('start')).length).toBe(2);
  expect((await sentOf('start'))[1]).toMatchObject({ agent: 'claude', confirm_partial: true });
  await helper({ type: 'started', session_id: 's-2', workspace_id: 'w1', agent: 'claude', protection: { status: 'orange', reasons: ['내 MCP 서버는 보호 밖에서 실행됩니다'], needs_confirm: false } });
  await expect(page.getByTestId('session-tab-new-cli:d2')).toHaveCount(0);
  await expect(page.getByTestId('session-tab-cli:s-2')).toBeVisible();
  await expect(page.getByTestId('session-tab-new-cli:d1')).toBeVisible();
  await expect(page.getByTestId('session-tab-new-cli:d3')).toBeVisible();
  expect(await sentOf('stop')).toEqual([]);
});

test('Korean CLI choices reflect the live xterm menu and never submit on navigation', async ({ openPanel }) => {
  const { page, connect, helper, sentOf } = await open(openPanel);
  await connect([{ ...codexSession(2), agent: 'claude' }, codexSession(1)]);
  for (const session_id of ['s-1', 's-2']) await helper({ type: 'replay', session_id, data: '', done: true });
  const show = (session_id: string, text: string) =>
    helper({ type: 'event', event: 'pty_output', session_id, data: Buffer.from('\x1b[2J\x1b[H' + text).toString('base64') });
  const guide = page.getByTestId('cli-guide');
  const confirm = page.getByTestId('cli-confirm');
  const inputs = async () => (await sentOf('input')).map((m) => [m.session_id, m.data]);

  await page.getByTestId('session-tab-cli:s-1').click();
  await show('s-1', [
    'Folder access', '/Users/me/Documents/Palinurus 폴더',
    'Config, hooks, and exec policies from untrusted folders stay disabled. Trusted project folders can still contribute settings.',
    "Skills still load, and tools follow your permission settings. Opening will not change saved trust.",
    '› 1. Open restricted', '  2. Back to Agent Command Center', 'enter continue · esc back · ^c quit',
  ].join('\r\n'));
  await expect(confirm).toContainText('제한 모드로 열기');
  expect(await inputs()).toEqual([]);
  await confirm.click();
  expect(await inputs()).toEqual([['s-1', '\r']]);

  const hooks = [
    'Hooks need review', '9 hooks are new or changed.', 'Hooks can run outside the sandbox after you trust them.',
    '› 1. Review hooks', '  2. Trust all and continue', "  3. Continue without trusting (hooks won't run)", 'enter confirm · esc skip',
  ].join('\r\n');
  await show('s-1', hooks);
  await expect(guide).toContainText('훅 9개');
  await guide.getByText('훅 실행 없이 계속', { exact: true }).click();
  expect(await inputs()).toEqual([['s-1', '\r'], ['s-1', '\x1b[B\x1b[B']]);
  await show('s-1', '');
  await expect(guide).toHaveCount(0);
  await show('s-1', hooks.replace('› 1.', '  1.').replace('  2.', '› 2.'));
  await expect(guide.locator('[aria-pressed=true]')).toContainText('모두 신뢰');
  await expect(confirm).toBeDisabled();
  await show('s-1', hooks.replace('› 1.', '  1.').replace('  3.', '› 3.'));
  await expect(confirm).toContainText('훅 실행 없이 계속');
  await confirm.click();
  await show('s-1', hooks + '\r\nReady for input');
  await expect(guide).toHaveCount(0);

  await page.getByTestId('session-tab-cli:s-2').click();
  await show('s-2', [
    'Adding a new directory:', '/private/tmp/pal-s-123-abcdef/t', "This session hasn't worked here before. Is this a directory you trust?",
    '❯ No, start without it', '  Yes, add it', 'Enter to confirm · Esc to exit',
  ].join('\r\n'));
  await expect(confirm).toContainText('추가 없이 시작');
  await confirm.click();
  expect((await inputs()).slice(-2)).toEqual([['s-1', '\r'], ['s-2', '\r']]);
});

test('both session menus dismiss on outside press, leaving the list or losing window focus', async ({ openPanel }) => {
  const { page, connect } = await open(openPanel);
  await connect();
  await page.getByTestId('new-model-mock').click();
  const row = page.getByTestId('chat-view-switcher');
  for (const [trigger, list] of [['session-add', 'new-session-menu'], ['session-all', 'all-sessions-menu']]) {
    const button = row.getByTestId(trigger);
    const menu = row.getByTestId(list);
    await button.click();
    await expect(menu).toBeVisible();
    await page.getByTestId('chat-input').click();
    await expect(menu).toHaveCount(0);
    await expect(page.getByTestId('chat-input')).toBeFocused();
    await button.click();
    await menu.getByRole('menuitem').first().hover();
    await menu.getByRole('menuitem').last().hover();
    await expect(menu).toBeVisible();
    await page.mouse.move(10, 600);
    await expect(menu).toHaveCount(0);
    await button.click();
    await button.click();
    await expect(menu).toHaveCount(0);
    await button.click();
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await expect(menu).toHaveCount(0);
  }
  await row.getByTestId('session-add').click();
  await row.getByTestId('session-all').click();
  await expect(row.getByTestId('new-session-menu')).toHaveCount(0);
  await expect(row.getByTestId('all-sessions-menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(row.getByTestId('all-sessions-menu')).toHaveCount(0);
});
