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

  // G1: the start form is in the Chat tab, in the first-start screen's place; the empty conversation is still no tab.
  await expect(page.getByTestId('first-start')).toHaveCount(0);
  await expect(page.locator('[data-testid^="session-tab-"]')).toHaveCount(0);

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
  await page.getByTestId('first-start').getByTestId('new-cli-codex2').click();
  await expect(page.getByTestId('terminal-setup')).toBeVisible();
  await expect(page.getByTestId('terminal-account-select')).toHaveValue('codex2');
  await page.getByTestId('terminal-effort-select').selectOption('high');
  await page.getByTestId('terminal-start').click();
  await expect.poll(async () => (await sentOf('start')).length).toBe(1);
  const [start] = await sentOf('start');
  expect(start).toMatchObject({ agent: 'codex', profile_env: { CODEX_HOME: '/Users/me/.codex-second' }, account_folders: ['/Users/me/.codex-second'], effort: 'high' });
});
