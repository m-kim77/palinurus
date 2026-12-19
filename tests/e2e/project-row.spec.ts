import type { Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { expect, mockSettings, test } from './fixtures';
import { freePort, mcpClient, textOf } from './mcp-client';
import { startMockLLM, startSite } from './servers';
import { unfoldContext } from './context-line';

// The project row and the folder-rights sheet of a direct chat (workspaces §3.5, session-screen
// §6.3), behind the sessionScreen setting. The browser's folder picker cannot be driven, so the
// panel's showDirectoryPicker is replaced by one that hands out real directory handles of the
// extension's private file system (they clone into IndexedDB and answer isSameEntry like picked ones).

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

/** Registers project "shop" with a folder "docs" (a stored handle only the project refers to). Returns the folder id. */
async function seedProject(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const docs = await root.getDirectoryHandle('docs', { create: true });
    const writer = await (await docs.getFileHandle('a.txt', { create: true })).createWritable();
    await writer.write('hello');
    await writer.close();
    const db: IDBDatabase = await new Promise((resolve, reject) => {
      const req = indexedDB.open('browser-pilot', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('folders', { keyPath: 'id' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('folders', 'readwrite');
      tx.objectStore('folders').put({ id: 'handle-docs', name: 'docs', handle: docs, addedAt: 1, projectOnly: true });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    await chrome.storage.local.set({ projects: { projects: [{ id: 'shop', name: 'shop', folders: [{ id: 'f-docs', name: 'docs', handleId: 'handle-docs' }] }], remembered: {} } });
    return 'f-docs';
  });
}

/** The panel's next showDirectoryPicker answers with a new private-file-system folder of this name (the same one for the same name). */
const pickerWill = (page: Page, name: string) =>
  page.evaluate(async (n) => {
    const root = await navigator.storage.getDirectory();
    const handle = await root.getDirectoryHandle(n, { create: true });
    (window as unknown as { showDirectoryPicker: () => Promise<FileSystemDirectoryHandle> }).showDirectoryPicker = async () => handle;
  }, name);

const projectsInStorage = (page: Page) => page.evaluate(async () => (await chrome.storage.local.get('projects')).projects);

async function openSheetFor(page: Page, view = 'chat-view-v1') {
  await unfoldContext(page.getByTestId(view));
  const row = page.getByTestId(view).getByTestId('project-row');
  await row.getByTestId('project-row-open').click();
  await expect(page.getByTestId('rights-project').locator('option[value="shop"]')).toHaveCount(1);
  await page.getByTestId('rights-project').selectOption('shop');
  return row;
}

test('the same project prefills its last rights in a new session, and a cancel leaves no trace', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', { ...mockSettings(llm.url), sessionScreen: true });
  const folder = await seedProject(page);
  await unfoldContext(page.getByTestId('chat-view-v1'));
  const row = page.getByTestId('chat-view-v1').getByTestId('project-row');
  await expect(row.getByTestId('project-row-summary')).toHaveText('프로젝트 없음');

  // First session: docs starts as "사용 안 함"; read only is applied.
  await openSheetFor(page);
  await expect(page.getByTestId(`rights-level-${folder}`)).toHaveValue('off');
  await page.getByTestId(`rights-level-${folder}`).selectOption('ro');
  await page.getByTestId('rights-apply').click();
  await expect(page.getByTestId('rights-sheet')).toHaveCount(0);
  await expect(row.getByTestId('project-row-summary')).toHaveText('shop · 폴더 1개');
  await expect(row.getByTestId('project-row-rights')).toContainText('docs 읽기 전용');

  // A new conversation tab with the same project starts with the last choice filled in.
  await page.getByTestId('session-add').click();
  await expect(page.getByTestId('chat-view-v2')).toBeVisible();
  await expect(page.getByTestId('chat-view-v2').getByTestId('project-row-summary')).toHaveText('프로젝트 없음');
  await openSheetFor(page, 'chat-view-v2');
  await expect(page.getByTestId(`rights-level-${folder}`)).toHaveValue('ro');

  // Change it, pick another folder, then cancel: the stored projects, the picked folder and both rows stay as they were.
  const before = await projectsInStorage(page);
  await page.getByTestId(`rights-level-${folder}`).selectOption('rw');
  await pickerWill(page, 'extra');
  await page.getByTestId('rights-add-folder').click();
  await expect(page.getByTestId('rights-folder')).toHaveCount(2);
  await page.getByTestId('rights-cancel').click();
  await expect(page.getByTestId('rights-sheet')).toHaveCount(0);
  expect(await projectsInStorage(page)).toEqual(before);
  await expect(page.getByTestId('chat-view-v2').getByTestId('project-row-summary')).toHaveText('프로젝트 없음');
  await expect(row.getByTestId('project-row-rights')).toContainText('docs 읽기 전용');

  // Opening it again shows the last applied choice, not the cancelled one.
  await openSheetFor(page, 'chat-view-v2');
  await expect(page.getByTestId(`rights-level-${folder}`)).toHaveValue('ro');
  await expect(page.getByTestId('rights-folder')).toHaveCount(1);
});

test('a picked folder is registered only on Apply, and the same folder is refused', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', { ...mockSettings(llm.url), sessionScreen: true });
  await seedProject(page);
  await openSheetFor(page);

  // The folder the project already has (the same directory) is refused.
  await pickerWill(page, 'docs');
  await page.getByTestId('rights-add-folder').click();
  await expect(page.getByTestId('rights-error')).toContainText('이미 이 프로젝트에 있는 폴더');
  await expect(page.getByTestId('rights-folder')).toHaveCount(1);

  await pickerWill(page, 'extra');
  await page.getByTestId('rights-add-folder').click();
  await expect(page.getByTestId('rights-folder')).toHaveCount(2);
  expect((await projectsInStorage(page)).projects[0].folders).toHaveLength(1);
  await page.getByTestId('rights-level-new-1').selectOption('ro');
  await page.getByTestId('rights-apply').click();
  await expect(page.getByTestId('project-row-summary').first()).toHaveText('shop · 폴더 1개');
  expect((await projectsInStorage(page)).projects[0].folders.map((f: { name: string }) => f.name)).toEqual(['docs', 'extra']);
});

const sessionKeys = (page: Page) => page.evaluate(async () => Object.keys(await chrome.storage.session.get(null)).filter((k) => k.startsWith('rights:')));

test('a chat view keeps its project and rights across a panel reload, and a closed view forgets them', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', { ...mockSettings(llm.url), sessionScreen: true });
  const folder = await seedProject(page);
  await openSheetFor(page);
  await page.getByTestId(`rights-level-${folder}`).selectOption('ro');
  await page.getByTestId('rights-apply').click();
  await expect(page.getByTestId('chat-view-v1').getByTestId('project-row-summary')).toHaveText('shop · 폴더 1개');
  expect(await sessionKeys(page)).toHaveLength(1);

  await page.reload();
  await unfoldContext(page.getByTestId('chat-view-v1'));
  const row = page.getByTestId('chat-view-v1').getByTestId('project-row');
  await expect(row.getByTestId('project-row-summary')).toHaveText('shop · 폴더 1개');
  await expect(row.getByTestId('project-row-rights')).toContainText('docs 읽기 전용');

  // A second view with its own rights; closing it removes its entry and leaves the first's.
  await page.getByTestId('session-add').click();
  await openSheetFor(page, 'chat-view-v2');
  await page.getByTestId(`rights-level-${folder}`).selectOption('rw');
  await page.getByTestId('rights-apply').click();
  await expect(page.getByTestId('chat-view-v2').getByTestId('project-row-rights')).toContainText('docs 읽기 및 쓰기');
  expect(await sessionKeys(page)).toHaveLength(2);
  // The ✕ shows on hover, as on a Chrome tab.
  await page.getByTestId('session-tab-cell-v2').hover();
  await page.getByTestId('session-tab-close-v2').click();
  await expect(page.getByTestId('chat-view-v2')).toHaveCount(0);
  expect(await sessionKeys(page)).toHaveLength(1);
});

test('an external MCP session sees no folder until the user gives it one in its rights sheet, and a lowered right works at once', async ({ openPanel }) => {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const { page } = await openPanel(site.url + '/', { ...mockSettings(llm.url), sessionScreen: true, delegateModels: ['mock'], bridge: { enabled: true, port, token } });
  const folder = await seedProject(page);
  const claude = await mcpClient('claude-code', port, token);
  try {
    await expect(page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
    await claude.callTool({ name: 'get_page', arguments: {} });
    expect(textOf(await claude.callTool({ name: 'list_files', arguments: {} }))).not.toContain('a.txt');

    await page.getByRole('tab', { name: /Claude Code ①/ }).click();
    const external = page.getByTestId('external-session');
    await unfoldContext(external);
    await expect(external.getByTestId('project-row-none')).toBeVisible();
    await external.getByTestId('project-row-open').click();
    await expect(page.getByTestId('rights-project').locator('option[value="shop"]')).toHaveCount(1);
    await page.getByTestId('rights-project').selectOption('shop');
    await page.getByTestId(`rights-level-${folder}`).selectOption('ro');
    await page.getByTestId('rights-apply').click();
    await expect(external.getByTestId('project-row-summary')).toHaveText('shop · 폴더 1개');
    await expect(page.getByTestId('rights-sheet')).toHaveCount(0);
    expect(textOf(await claude.callTool({ name: 'list_files', arguments: {} }))).toContain('a.txt');

    const request = claude.callTool({ name: 'delegate_task', arguments: { model: 'Mock · mock-model', task: 'read the page', request_folders: true } });
    const grant = page.getByTestId('delegate-folders');
    await expect(grant).toBeVisible();
    await expect(grant.locator('select')).toHaveValue('none');
    await expect(grant.locator('option[value="write"]')).toHaveCount(0);
    await grant.locator('select').selectOption('read');
    await grant.getByRole('button', { name: '적용하고 시작' }).click();
    const started = JSON.parse(textOf(await request));
    expect(started.offered_tools).toContain('read_file');
    expect(started.offered_tools).not.toContain('write_file');
    await claude.callTool({ name: 'get_delegate_result', arguments: { run: started.run, wait_seconds: 10 } });

    // Taking the right back works on the session's very next call.
    await external.getByTestId('project-row-open').click();
    await expect(page.getByTestId(`rights-level-${folder}`)).toHaveValue('ro');
    await page.getByTestId(`rights-level-${folder}`).selectOption('off');
    await page.getByTestId('rights-apply').click();
    await expect(page.getByTestId('rights-sheet')).toHaveCount(0);
    expect(textOf(await claude.callTool({ name: 'list_files', arguments: {} }))).not.toContain('a.txt');
  } finally {
    await claude.close();
  }
});

for (const level of ['rw', 'ro']) {
  test('project ' + level + ' checks live write rights, numbers collisions and edits only with a revision', async ({ openPanel }) => {
    const { page } = await openPanel(site.url + '/', { ...mockSettings(llm.url), sessionScreen: true });
    const folder = await seedProject(page);
    await openSheetFor(page);
    await page.getByTestId('rights-level-' + folder).selectOption(level);
    await page.getByTestId('rights-apply').click();
    await expect(page.getByTestId('rights-sheet')).toHaveCount(0);
    await page.getByTestId('chat-input').fill('scenario:project-write');
    await page.getByTestId('send').click();
    await expect(page.getByTestId('send')).toBeVisible({ timeout: 30000 });
    const files = await page.evaluate(async () => {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('docs');
      const read = async (name: string) => (await (await dir.getFileHandle(name)).getFile()).text();
      return [await read('a.txt'), await read('a (2).txt').catch(() => null)];
    });
    expect(files).toEqual(level === 'rw' ? ['edited', 'second'] : ['hello', null]);
  });
}
