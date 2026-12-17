// A CLI start with folder rights (ws4-plan E4), behind sessionScreen, against a fake helper: the panel's 'terminal' port is
// replaced, so what the panel sends can be read and helper messages (pick answers, protection refusals) can be played back.
import type { Page } from '@playwright/test';
import type { ExtToHelperMessage, HelperToExtMessage, PanelToSwMessage, ProtectionStatus } from '../../src/lib/native/protocol';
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

const RED: ProtectionStatus = { status: 'red', reasons: ['설정을 만들지 못했습니다'], needs_confirm: true };
const GREEN: ProtectionStatus = { status: 'green', reasons: [], needs_confirm: false };
const WORKSPACES = [
  { workspace_id: 'w-dev', mode: 'developer', name: 'Dev', last_used: '2026-12-14T00:00:00Z' },
  { workspace_id: 'w-asst', mode: 'assistant', name: 'Asst', last_used: '2026-12-13T00:00:00Z' },
] as const;

async function open(openPanel: (url: string, settings?: object) => Promise<{ page: Page }>) {
  const { page } = await openPanel(site.url + '/', { ...mockSettings(llm.url), terminal: { enabled: true }, sessionScreen: true });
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
  const helper = (message: HelperToExtMessage) => emit({ kind: 'helper', message });
  const connect = async () => {
    await emit({
      kind: 'status', state: 'connected', session: null, sessions: [],
      hello: { type: 'hello', version: '0.1.3', os: 'darwin', agents: [{ id: 'codex', name: 'Codex', tier: 'full' }] },
    });
    await helper({ type: 'workspaces', workspaces: [...WORKSPACES], done: true });
  };
  return { page, helper, sentOf, connect };
}

test('a red status does not launch the CLI until the user confirms, and the confirmation is never remembered', async ({ openPanel }) => {
  const { page, helper, sentOf, connect } = await open(openPanel);
  await connect();
  await page.getByTestId('new-cli-default:codex').click();
  await expect(page.getByTestId('terminal-setup')).toBeVisible();
  await page.getByTestId('terminal-workspace-select').selectOption('w-dev');
  await page.getByTestId('terminal-start').click();

  // Every start asks for protection; with no project it carries no folders, and developer mode has the internet on.
  await expect.poll(async () => (await sentOf('start')).length).toBe(1);
  expect((await sentOf('start'))[0]).toMatchObject({ rights: { folders: [], internet: true } });
  expect((await sentOf('start'))[0]).not.toHaveProperty('confirm_unprotected');

  await helper({ type: 'error', code: 'protection_failed', message: 'x', protection: RED });
  const prompt = page.getByTestId('protection-prompt');
  await expect(prompt).toBeVisible();
  await expect(prompt.getByTestId('protection-prompt-status')).toContainText('🔴');
  await expect(prompt).toContainText('설정을 만들지 못했습니다');
  await expect(page.getByTestId('protection-confirm')).toHaveText('보호 없이 이번만 시작');
  // Nothing launched: no second start, no session tab.
  await page.waitForTimeout(300);
  expect(await sentOf('start')).toHaveLength(1);
  await expect(page.locator('[data-testid^="session-tab-"]')).toHaveCount(0);

  await page.getByTestId('protection-confirm').click();
  await expect.poll(async () => (await sentOf('start')).length).toBe(2);
  expect((await sentOf('start'))[1]).toMatchObject({ confirm_unprotected: true });
  await expect(prompt).toHaveCount(0);
  await helper({ type: 'started', session_id: 's-1', workspace_id: 'w-dev', agent: 'codex', protection: { ...RED, needs_confirm: false } });
  // The status is on the session's project row afterwards.
  await expect(page.getByTestId('session-tab-s-1')).toBeVisible();
  await expect(page.getByTestId('cli-project-protection')).toHaveAttribute('data-level', 'red');

  // The next start asks again.
  await page.getByTestId('terminal-session-strip').getByTestId('session-add').click();
  await page.getByTestId('terminal-session-strip').getByTestId('new-cli-default:codex').click();
  await page.getByTestId('terminal-start').click();
  await expect.poll(async () => (await sentOf('start')).length).toBe(3);
  expect((await sentOf('start'))[2]).not.toHaveProperty('confirm_unprotected');
});

test('folders come from the helper dialog; assistant mode starts with the internet off; the rights go out with start', async ({ openPanel }) => {
  const { page, helper, sentOf, connect } = await open(openPanel);
  await connect();
  await page.getByTestId('new-cli-default:codex').click();
  await page.getByTestId('terminal-workspace-select').selectOption('w-asst');
  await expect(page.getByTestId('cli-project-internet')).toHaveText('인터넷 끔');

  await page.getByTestId('cli-project-open').click();
  const sheet = page.getByTestId('cli-rights-sheet');
  await sheet.getByTestId('rights-new-project-input').fill('shop');
  await sheet.getByTestId('rights-new-project-submit').click();
  await sheet.getByTestId('rights-add-folder').click();
  await expect.poll(async () => (await sentOf('pick_folder')).length).toBe(1);
  const [pick] = await sentOf('pick_folder');
  expect(pick).toMatchObject({ kind: 'project' });
  await helper({ type: 'folder_picked', request_id: pick!.request_id, path: '/Users/me/shop', name: 'shop' });
  const row = sheet.getByTestId('rights-folder');
  await expect(row).toHaveCount(1);
  await row.locator('input[type=radio]').nth(2).check(); // 읽기 및 쓰기
  await sheet.getByTestId('rights-internet-on').check();
  await sheet.getByTestId('rights-apply').click();
  await expect(page.getByTestId('cli-rights-sheet')).toHaveCount(0);
  await expect(page.getByTestId('cli-project-summary')).toHaveText('shop · 폴더 1개');
  await expect(page.getByTestId('cli-project-internet')).toHaveText('인터넷 켬');

  await page.getByTestId('terminal-start').click();
  await expect.poll(async () => (await sentOf('start')).length).toBe(1);
  expect((await sentOf('start'))[0]).toMatchObject({ rights: { folders: [{ path: '/Users/me/shop', access: 'rw' }], internet: true } });
});

test('an orange refusal is answered with the partial confirmation only', async ({ openPanel }) => {
  const { page, helper, sentOf, connect } = await open(openPanel);
  await connect();
  await page.getByTestId('new-cli-default:codex').click();
  await page.getByTestId('terminal-start').click();
  await expect.poll(async () => (await sentOf('start')).length).toBe(1);
  await helper({ type: 'error', code: 'protection_needs_confirm', message: 'x', protection: { status: 'orange', reasons: ['내 MCP 서버는 보호 밖에서 실행됩니다'], needs_confirm: true } });
  await expect(page.getByTestId('protection-prompt')).toContainText('🟠');
  await page.getByTestId('protection-confirm').click();
  await expect.poll(async () => (await sentOf('start')).length).toBe(2);
  const second = (await sentOf('start'))[1]!;
  expect(second).toMatchObject({ confirm_partial: true });
  expect(second).not.toHaveProperty('confirm_unprotected');
});

test('a direct chat never shows a protection status', async ({ openPanel }) => {
  const { page, helper, connect } = await open(openPanel);
  await connect();
  await page.getByTestId('new-cli-default:codex').click();
  await page.getByTestId('terminal-start').click();
  await helper({ type: 'started', session_id: 's-1', workspace_id: 'w-dev', agent: 'codex', protection: GREEN });
  await expect(page.getByTestId('cli-project-protection')).toHaveAttribute('data-level', 'green');

  // The conversation tab: its project row has no status, and no status element exists there at all.
  await page.getByTestId('tab-chat').click();
  if (await page.getByTestId('first-start').isVisible()) await page.getByTestId('new-model-mock').click();
  const chat = page.getByTestId('chat-view-v1');
  await expect(chat).toBeVisible();
  await expect(chat.getByTestId('project-row')).toBeVisible();
  await expect(chat.locator('[data-testid="protection-status"], [data-testid^="cli-project"], [data-testid="project-protection"]')).toHaveCount(0);
  await chat.getByTestId('project-row-open').click();
  await expect(page.getByTestId('rights-sheet')).toBeVisible();
  await expect(page.getByTestId('rights-sheet').locator('[data-testid*="protection"], [data-testid="rights-internet"]')).toHaveCount(0);
});
