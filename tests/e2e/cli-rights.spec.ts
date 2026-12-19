// A CLI start with folder rights (ws4-plan E4), behind sessionScreen, against a fake helper: the panel's 'terminal' port is
// replaced, so what the panel sends can be read and helper messages (pick answers, protection refusals) can be played back.
import type { Page } from '@playwright/test';
import type { ExtToHelperMessage, HelperToExtMessage, PanelToSwMessage, ProtectionStatus } from '../../src/lib/native/protocol';
import { unfoldContext } from './context-line';
import { expect, mockSettings, openSettings, test } from './fixtures';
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
    // check_folders is answered here: every folder is "ok" unless a test sets __fake.checkStates[path].
    const checkStates: Record<string, string> = {};
    const fakePort = {
      name: 'terminal',
      postMessage: (m: unknown) => {
        posted.push(m);
        const msg = (m as { kind?: string; message?: { type?: string; request_id?: string; paths?: string[] } }).message;
        if ((m as { kind?: string }).kind === 'helper' && msg?.type === 'check_folders') {
          const results = (msg.paths ?? []).map((path) => ({ path, state: checkStates[path] ?? 'ok' }));
          setTimeout(() => listeners.forEach((f) => f({ kind: 'helper', message: { type: 'folders_checked', request_id: msg.request_id, results } })), 0);
        }
      },
      disconnect: () => {},
      onMessage: { addListener: (f: (m: unknown) => void) => listeners.add(f), removeListener: (f: (m: unknown) => void) => listeners.delete(f), hasListener: () => false },
      onDisconnect: { addListener: () => {}, removeListener: () => {}, hasListener: () => false },
    };
    chrome.runtime.connect = ((info?: chrome.runtime.ConnectInfo) =>
      info?.name === 'terminal' ? (fakePort as unknown as chrome.runtime.Port) : origConnect(info as chrome.runtime.ConnectInfo)) as typeof chrome.runtime.connect;
    (window as unknown as Record<string, unknown>).__fake = { posted, checkStates, emit: (m: unknown) => listeners.forEach((f) => f(m)) };
  });
  await page.reload();
  await page.setViewportSize({ width: 420, height: 800 });
  const emit = (message: unknown) => page.evaluate((m) => (window as unknown as { __fake: { emit: (x: unknown) => void } }).__fake.emit(m), message);
  const sentOf = async <T extends ExtToHelperMessage['type']>(type: T) =>
    (await page.evaluate(() => (window as unknown as { __fake: { posted: PanelToSwMessage[] } }).__fake.posted)).flatMap((m) =>
      m.kind === 'helper' && m.message.type === type ? [m.message as Extract<ExtToHelperMessage, { type: T }>] : [],
    );
  const helper = (message: HelperToExtMessage) => emit({ kind: 'helper', message });
  const setCheckState = (path: string, state: string) =>
    page.evaluate(([p, st]) => void ((window as unknown as { __fake: { checkStates: Record<string, string> } }).__fake.checkStates[p!] = st!), [path, state]);
  const connect = async () => {
    await emit({
      kind: 'status', state: 'connected', session: null, sessions: [],
      hello: { type: 'hello', version: '0.1.3', os: 'darwin', agents: [{ id: 'codex', name: 'Codex', tier: 'full' }] },
    });
    await helper({ type: 'workspaces', workspaces: [...WORKSPACES], done: true });
  };
  return { page, helper, sentOf, connect, setCheckState };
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
  await expect(page.locator('[data-testid^="session-tab-cli:"]')).toHaveCount(0);

  await page.getByTestId('protection-confirm').click();
  await expect.poll(async () => (await sentOf('start')).length).toBe(2);
  expect((await sentOf('start'))[1]).toMatchObject({ confirm_unprotected: true });
  await expect(prompt).toHaveCount(0);
  await helper({ type: 'started', session_id: 's-1', workspace_id: 'w-dev', agent: 'codex', protection: { ...RED, needs_confirm: false } });
  // The status is on the session's project row afterwards.
  await expect(page.getByTestId('session-tab-cli:s-1')).toBeVisible();
  await expect(page.getByTestId('cli-project-protection')).toHaveAttribute('data-level', 'red');

  // The next start asks again.
  await page.getByTestId('chat-view-switcher').getByTestId('session-add').click();
  await page.getByTestId('chat-view-switcher').getByTestId('new-cli-default:codex').click();
  await page.getByTestId('terminal-start').click();
  await expect.poll(async () => (await sentOf('start')).length).toBe(3);
  expect((await sentOf('start'))[2]).not.toHaveProperty('confirm_unprotected');
});

test('Permissions can restrict terminal internet for new sessions', async ({ openPanel }) => {
  const { page, sentOf, connect } = await open(openPanel);
  await openSettings(page, 'autoallow');
  const toggle = page.getByTestId('terminal-allow-internet');
  await expect(toggle).toBeChecked();
  await toggle.uncheck();
  await expect(toggle).not.toBeChecked();
  await page.reload();
  await connect();
  await page.getByTestId('new-cli-default:codex').click();
  await page.getByTestId('terminal-workspace-select').selectOption('w-dev');
  await page.getByTestId('terminal-start').click();
  await expect.poll(async () => (await sentOf('start'))[0]?.rights?.internet).toBe(false);
});

test('folders come from the helper dialog; assistant mode permits internet by default; the rights go out with start', async ({ openPanel }) => {
  const { page, helper, sentOf, connect } = await open(openPanel);
  await connect();
  await page.getByTestId('new-cli-default:codex').click();
  await page.getByTestId('terminal-workspace-select').selectOption('w-asst');
  await expect(page.getByTestId('terminal-mode-internet')).toHaveCount(0);
  // No project yet: no project chip; other folders are offered from the 📁 menu.
  await expect(page.getByTestId('cli-project-open')).toHaveCount(0);

  await page.getByTestId('terminal-workspace-select').selectOption('__other_folders__');
  const sheet = page.getByTestId('cli-rights-sheet');
  await sheet.getByTestId('rights-create').click();
  await sheet.getByTestId('rights-new-project-input').fill('shop');
  await sheet.getByTestId('rights-new-project-submit').click();
  await sheet.getByTestId('rights-add-folder').click();
  await expect.poll(async () => (await sentOf('pick_folder')).length).toBe(1);
  const [pick] = await sentOf('pick_folder');
  expect(pick).toMatchObject({ kind: 'project' });
  await helper({ type: 'folder_picked', request_id: pick!.request_id, path: '/Users/me/shop', name: 'shop' });
  const row = sheet.getByTestId('rights-folder');
  await expect(row).toHaveCount(1);
  await row.locator('select').selectOption('rw'); // 읽기 및 쓰기
  await expect(sheet.getByTestId('rights-internet')).toHaveCount(0);
  await sheet.getByTestId('rights-apply').click();
  await expect(page.getByTestId('cli-rights-sheet')).toHaveCount(0);
  await expect(page.getByTestId('cli-project-summary')).toHaveText('shop · 폴더 1개');
  await expect(page.getByTestId('terminal-mode-internet')).toHaveCount(0);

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
  // Started with a CLI only, the conversation is opened from ＋ (G1).
  await page.getByTestId('chat-view-switcher').getByTestId('session-add').click();
  await page.getByTestId('chat-view-switcher').getByTestId('new-model-mock').click();
  const chat = page.getByTestId('chat-view-v1');
  await expect(chat).toBeVisible();
  await unfoldContext(chat);
  await expect(chat.getByTestId('project-row')).toBeVisible();
  await expect(chat.locator('[data-testid="protection-status"], [data-testid^="cli-project"], [data-testid="project-protection"]')).toHaveCount(0);
  await chat.getByTestId('project-row-open').click();
  await expect(page.getByTestId('rights-sheet')).toBeVisible();
  await expect(page.getByTestId('rights-sheet').locator('[data-testid*="protection"], [data-testid="rights-internet"]')).toHaveCount(0);
});

/** Makes the project "shop" with one folder at `path` (read and write) in the start form of Codex, as the other tests do. */
async function applyShop(page: Page, helper: (m: HelperToExtMessage) => Promise<unknown>, sentOf: (t: 'pick_folder') => Promise<Array<{ request_id?: string }>>, path: string) {
  await page.getByTestId('terminal-workspace-select').selectOption('__other_folders__');
  const sheet = page.getByTestId('cli-rights-sheet');
  await sheet.getByTestId('rights-create').click();
  await sheet.getByTestId('rights-new-project-input').fill('shop');
  await sheet.getByTestId('rights-new-project-submit').click();
  await sheet.getByTestId('rights-add-folder').click();
  await expect.poll(async () => (await sentOf('pick_folder')).length).toBe(1);
  await helper({ type: 'folder_picked', request_id: (await sentOf('pick_folder'))[0]!.request_id, path, name: 'shop' });
  await sheet.getByTestId('rights-folder').locator('select').selectOption('rw');
  await sheet.getByTestId('rights-apply').click();
  await expect(page.getByTestId('cli-rights-sheet')).toHaveCount(0);
}

const remembered = (page: Page) =>
  page.evaluate(async () => ((await chrome.storage.local.get('projects')).projects as { remembered?: Record<string, Record<string, string>> } | undefined)?.remembered ?? {});

test('what the sheet applied is remembered for the project only once a start succeeds', async ({ openPanel }) => {
  const { page, helper, sentOf, connect } = await open(openPanel);
  await connect();
  await page.getByTestId('new-cli-default:codex').click();
  await page.getByTestId('terminal-workspace-select').selectOption('w-dev');
  await applyShop(page, helper, sentOf, '/Users/me/shop');
  // Applied, not started: nothing remembered.
  expect(Object.keys(await remembered(page))).toHaveLength(0);

  await page.getByTestId('terminal-start').click();
  await expect.poll(async () => (await sentOf('start')).length).toBe(1);
  await helper({ type: 'error', code: 'protection_failed', message: 'x', protection: RED });
  await expect(page.getByTestId('protection-prompt')).toBeVisible();
  // A refused start is not a start either.
  expect(Object.keys(await remembered(page))).toHaveLength(0);

  await page.getByTestId('protection-confirm').click();
  await helper({ type: 'started', session_id: 's-1', workspace_id: 'w-dev', agent: 'codex', protection: { ...RED, needs_confirm: false } });
  await expect(page.getByTestId('session-tab-cli:s-1')).toBeVisible();
  await expect.poll(async () => Object.values(await remembered(page)).map((r) => Object.values(r))).toEqual([['rw']]);
  // The session's own rights are kept for a panel reload, by its id.
  const kept = await page.evaluate(async () => Object.keys(await chrome.storage.session.get(null)).filter((k) => k.startsWith('cli-rights:')));
  expect(kept).toEqual(['cli-rights:s-1']);
});

test('a folder the helper cannot find is picked again, and the start goes out with the new path', async ({ openPanel }) => {
  const { page, helper, sentOf, connect } = await open(openPanel);
  await connect();
  await page.getByTestId('new-cli-default:codex').click();
  await page.getByTestId('terminal-workspace-select').selectOption('w-dev');
  await applyShop(page, helper, sentOf, '/Users/me/shop');
  await page.getByTestId('terminal-start').click();
  await expect.poll(async () => (await sentOf('start')).length).toBe(1);
  expect((await sentOf('start'))[0]).toMatchObject({ rights: { folders: [{ path: '/Users/me/shop', access: 'rw' }] } });

  await helper({ type: 'error', code: 'protection_failed', message: 'x', protection: { status: 'red', reasons: ['‘shop’ 폴더가 옮겨졌거나 지워졌습니다. 다시 골라 주세요.'], needs_confirm: true } });
  const repick = page.getByTestId('protection-repick');
  await expect(repick).toContainText('shop');
  await expect(page.getByTestId('protection-start-again')).toHaveCount(0);
  await repick.locator('button[data-testid^="protection-repick-"]').click();
  await expect.poll(async () => (await sentOf('pick_folder')).length).toBe(2);
  await helper({ type: 'folder_picked', request_id: (await sentOf('pick_folder'))[1]!.request_id, path: '/Users/me/work/shop', name: 'shop' });
  await page.getByTestId('protection-start-again').click();

  // The re-picked folder does not keep its old level: the sheet reopens with it at "not used", and nothing is started yet.
  await expect(page.getByTestId('protection-prompt')).toHaveCount(0);
  const sheet = page.getByTestId('cli-rights-sheet');
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId('rights-folder').locator('select')).toHaveValue('off');
  expect(await sentOf('start')).toHaveLength(1);
  await sheet.getByTestId('rights-folder').locator('select').selectOption('rw');
  await sheet.getByTestId('rights-apply').click();
  await page.getByTestId('terminal-start').click();

  await expect.poll(async () => (await sentOf('start')).length).toBe(2);
  const second = (await sentOf('start'))[1]!;
  // The picked-again path, at the level the user chose again, and no one-time confirmation.
  expect(second).toMatchObject({ rights: { folders: [{ path: '/Users/me/work/shop', access: 'rw' }] } });
  expect(second).not.toHaveProperty('confirm_unprotected');
  await expect(page.getByTestId('protection-prompt')).toHaveCount(0);
});

test('the helper lists the stale folders by code, and the start waits for the re-pick', async ({ openPanel }) => {
  const { page, helper, sentOf, connect } = await open(openPanel);
  await connect();
  await page.getByTestId('new-cli-default:codex').click();
  await page.getByTestId('terminal-workspace-select').selectOption('w-dev');
  await applyShop(page, helper, sentOf, '/Users/me/shop');
  await page.getByTestId('terminal-start').click();
  await expect.poll(async () => (await sentOf('start')).length).toBe(1);

  // The code and the list decide; the reason text names no folder, so nothing could be read from it.
  await helper({ type: 'error', code: 'protection_failed', message: 'x', reason_code: 'folders_stale', folders: ['/Users/me/shop'], protection: RED });
  await expect(page.getByTestId('protection-repick')).toContainText('shop');
  await expect(page.getByTestId('protection-prompt')).toContainText('설정을 만들지 못했습니다');
});

test('stored folders are checked before a start: a stale one goes to the re-pick prompt and nothing is started', async ({ openPanel }) => {
  const { page, helper, sentOf, connect, setCheckState } = await open(openPanel);
  await connect();
  await page.getByTestId('new-cli-default:codex').click();
  await page.getByTestId('terminal-workspace-select').selectOption('w-dev');
  await applyShop(page, helper, sentOf, '/Users/me/shop');
  await setCheckState('/Users/me/shop', 'missing');
  await page.getByTestId('terminal-start').click();

  await expect.poll(async () => (await sentOf('check_folders')).length).toBe(1);
  expect((await sentOf('check_folders'))[0]).toMatchObject({ paths: ['/Users/me/shop'] });
  const repick = page.getByTestId('protection-repick');
  await expect(repick).toContainText('shop');
  await expect(page.getByTestId('protection-confirm')).toHaveText('보호 없이 이번만 시작');
  expect(await sentOf('start')).toHaveLength(0);

  await repick.locator('button[data-testid^="protection-repick-"]').click();
  await expect.poll(async () => (await sentOf('pick_folder')).length).toBe(2);
  await helper({ type: 'folder_picked', request_id: (await sentOf('pick_folder'))[1]!.request_id, path: '/Users/me/work/shop', name: 'shop' });
  await page.getByTestId('protection-start-again').click();
  const sheet = page.getByTestId('cli-rights-sheet');
  await expect(sheet.getByTestId('rights-folder').locator('select')).toHaveValue('off');
  await sheet.getByTestId('rights-folder').locator('select').selectOption('rw');
  await sheet.getByTestId('rights-apply').click();
  await page.getByTestId('terminal-start').click();

  // The new path is checked too (ok), then the start goes out with it.
  await expect.poll(async () => (await sentOf('start')).length).toBe(1);
  expect((await sentOf('check_folders'))[1]).toMatchObject({ paths: ['/Users/me/work/shop'] });
  expect((await sentOf('start'))[0]).toMatchObject({ rights: { folders: [{ path: '/Users/me/work/shop', access: 'rw' }] } });
  expect((await sentOf('start'))[0]).not.toHaveProperty('confirm_unprotected');
});
