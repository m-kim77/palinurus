// The terminal tab through the whole chain, with nothing mocked on the path:
// panel -> service worker -> native host (the real helper, built with -tags e2e) -> PTY -> fake CLI.
// Needs `go` and `node` on PATH. Everything lives in temp folders: Chrome's own temporary user-data-dir
// (which holds the Native Messaging manifest), a throwaway HOME for the helper, a patched copy of the build.
import { chromium, expect, test, type BrowserContext, type Page, type Worker } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { freePort } from './mcp-client';
import { startSite } from './servers';
import { openSettings } from './fixtures';

const EXT_DIR = process.env.EXT_DIR ?? join(import.meta.dirname, '../../dist');
const HELPER_SRC = join(import.meta.dirname, '../../helper');
const FAKE_CLI = join(import.meta.dirname, 'fixtures/fake-cli.mjs');
const HOST_NAME = 'com.palinurus.helper';

let site: Awaited<ReturnType<typeof startSite>>;
let root: string;
let helperBinary: string;

test.beforeAll(async () => {
  site = await startSite();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'palinurus-e2e-native-')));
  helperBinary = join(root, 'palinurus-helper');
  // The e2e tag adds the fake-cli preset and a folder chooser that needs no dialog. Release builds have neither.
  execFileSync('go', ['build', '-tags', 'e2e', '-o', helperBinary, '.'], { cwd: HELPER_SRC, stdio: 'inherit' });
});
test.afterAll(async () => {
  await site.close();
  rmSync(root, { recursive: true, force: true });
});

interface Rig {
  codexVersionProbe: string;
  context: BrowserContext;
  sw: Worker;
  extensionId: string;
  target: Page;
  tabId: number;
  ctlDir: string;
  home: string;
  project: string;
  port: number;
  token: string;
  openPanel: () => Promise<Page>;
  sendToCli: (...lines: string[]) => void;
  dispose: () => Promise<void>;
}

/** Chrome with a patched copy of the build, a host manifest in its own user-data-dir and a helper whose HOME is a temp folder. */
async function startRig(name: string, npmCodex = false): Promise<Rig> {
  const dir = mkdtempSync(join(root, `${name}-`));
  const [userData, home, project, ctlDir, extDir] = ['user-data', 'home', 'project', 'ctl', 'ext'].map((n) => join(dir, n));
  for (const d of [userData, home, project, ctlDir]) mkdirSync(d);

  // nativeMessaging is an optional permission that only a user gesture and Chrome's prompt can grant, and
  // the prompt cannot be answered in automation. The test copy of the build lists it as a required permission.
  cpSync(EXT_DIR, extDir, { recursive: true });
  const manifestPath = join(extDir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.permissions = [...manifest.permissions, ...manifest.optional_permissions.filter((p: string) => p === 'nativeMessaging')];
  manifest.optional_permissions = manifest.optional_permissions.filter((p: string) => p !== 'nativeMessaging');
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

  const cli = join(ctlDir, 'fake-cli.mjs');
  cpSync(FAKE_CLI, cli);
  chmodSync(cli, 0o755);
  // Chrome starts this wrapper as the native host: it fixes HOME and the fake CLI's locations, then becomes the helper.
  const wrapper = join(dir, 'host.sh');
  const codexVersionProbe = join(dir, 'codex-version-probe');
  const exported: Record<string, string> = { HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, PALINURUS_E2E_CLI: cli, PALINURUS_E2E_FOLDER: project, PALINURUS_E2E_DIR: ctlDir };
  if (npmCodex) {
    const tools = join(home, 'shell-tools');
    const npmBin = join(home, '.npm-global', 'bin');
    mkdirSync(tools);
    mkdirSync(npmBin, { recursive: true });
    symlinkSync(process.execPath, join(tools, 'node'));
    writeFileSync(join(npmBin, 'codex'), `#!/usr/bin/env node
if (process.argv.includes('--version')) {
  if (process.argv[1].endsWith('/codex')) require('node:fs').writeFileSync(${JSON.stringify(codexVersionProbe)}, '1.2.3');
  console.log('codex-cli 1.2.3');
}
else if (!process.argv.includes('--help')) {
  const nodeFromPath = process.env.PATH.split(':').some((dir) => dir === ${JSON.stringify(tools)});
  if (process.argv.includes('--session-id')) {
    const id = process.argv[process.argv.indexOf('--session-id') + 1];
    const folder = require('node:path').join(process.env.HOME, '.claude', 'projects', process.cwd().replace(/[^A-Za-z0-9]/g, '-'));
    const fs = require('node:fs');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(folder + '/' + id + '.jsonl', JSON.stringify({sessionId:id, type:'assistant', message:{role:'assistant', content:'Bound Claude reply'}}) + '\\n');
    console.log('CLAUDE-READY');
    process.stdin.on('data', () => console.log('INPUT-OK'));
  } else if (nodeFromPath) console.log('NPM-CODEX-READY');
  setInterval(() => {}, 1000);
}
`, { mode: 0o755 });
    symlinkSync(join(npmBin, 'codex'), join(npmBin, 'claude'));
    const shell = join(home, 'login-shell');
    writeFileSync(shell, `#!/bin/sh
printf 'shell startup banner\\n'
export PATH='${npmBin}:${tools}':"$PATH"
exec /bin/sh -c "$2"
`, { mode: 0o755 });
    exported.SHELL = shell;
    exported.PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
  }
  writeFileSync(wrapper, `#!/bin/sh\n${Object.entries(exported).map(([k, v]) => `export ${k}='${v}'`).join('\n')}\nprintf '%s' "$$" > '${join(ctlDir, 'host-pid')}'\nexec '${helperBinary}' "$@"\n`);
  chmodSync(wrapper, 0o755);

  const context = await chromium.launchPersistentContext(userData, {
    channel: 'chromium',
    headless: !process.env.HEADED,
    viewport: { width: 1200, height: 800 },
    args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, '--host-resolver-rules=MAP *.test 127.0.0.1'],
  });
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker');
  const extensionId = new URL(sw.url()).host;

  // Chrome reads <user-data-dir>/NativeMessagingHosts for a non-default profile directory; it looks the file up on connectNative.
  mkdirSync(join(userData, 'NativeMessagingHosts'), { recursive: true });
  writeFileSync(
    join(userData, 'NativeMessagingHosts', `${HOST_NAME}.json`),
    JSON.stringify({ name: HOST_NAME, description: 'Palinurus e2e', path: wrapper, type: 'stdio', allowed_origins: [`chrome-extension://${extensionId}/`] }),
  );

  const port = await freePort();
  const token = 'e2e-token-' + Math.random().toString(16).slice(2);
  const target = await context.newPage();
  await target.goto(site.url + '/');
  const probe = await context.newPage();
  await probe.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  const tabId: number = await probe.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)!.id!, target.url());
  await probe.evaluate((s) => chrome.storage.local.set({ settings: s }), { language: 'ko', sessionScreen: false, terminal: { enabled: true }, bridge: { enabled: true, port, token } });
  await probe.close();

  const openPanel = async () => {
    const panel = await context.newPage();
    await panel.goto(`chrome-extension://${extensionId}/sidepanel.html?tabId=${tabId}`);
    await panel.setViewportSize({ width: 420, height: 800 });
    await panel.getByTestId('tab-terminal').click();
    await expect(panel.getByTestId('terminal-tab')).toBeVisible({ timeout: 10_000 });
    return panel;
  };
  return {
    context, sw, extensionId, target, tabId, ctlDir, home, project, codexVersionProbe, port, token, openPanel,
    sendToCli: (...lines) => appendFileSync(join(ctlDir, 'cmd'), lines.map((l) => l + '\n').join('')),
    dispose: async () => {
      await context.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** The rows of the xterm in the panel, one string per row. */
const termRows = (panel: Page) =>
  panel.evaluate(() => [...document.querySelectorAll('.xterm-rows > div')].map((row) => row.textContent ?? '').filter((row) => row.trim() !== ''));
const termText = async (panel: Page) => (await termRows(panel)).join('\n');
const countOf = (text: string, needle: string) => text.split(needle).length - 1;
const lastSize = (text: string) => {
  const found = [...text.matchAll(/SIZE:(\d+) (\d+)/g)].at(-1);
  return found ? { rows: Number(found[1]), cols: Number(found[2]) } : null;
};

async function type(panel: Page, text: string) {
  await panel.locator('.xterm-helper-textarea').focus();
  await panel.keyboard.type(text);
  await panel.keyboard.press('Enter');
}

/** The e2e helper answers the folder dialog. */
async function addWorkspace(panel: Page, mode: 'assistant' | 'developer') {
  await expect(panel.getByTestId('terminal-setup')).toBeVisible({ timeout: 30_000 });
  await panel.getByTestId('terminal-workspace-select').selectOption('__add_workspace__');
  await panel.getByTestId('terminal-tab-ws-name').fill('e2e project');
  await panel.getByTestId('terminal-tab-ws-mode').selectOption(mode);
  await panel.getByTestId('terminal-tab-ws-submit').click();
  await expect(panel.getByTestId('terminal-workspace-select')).toContainText('e2e project');
}

async function startSession(panel: Page) {
  await addWorkspace(panel, 'developer');
  await expect(panel.getByTestId('terminal-agent-select')).toContainText('Fake CLI');
  await panel.getByTestId('terminal-agent-select').selectOption('fake-cli');
  await panel.getByTestId('terminal-start').click();
  await expect(panel.locator('.xterm-rows')).toContainText('FAKE-CLI-READY', { timeout: 15_000 });
}

test('npm-style Codex runs through the native host with Chrome’s minimal PATH', async () => {
  const rig = await startRig('npm-codex', true);
  try {
    const panel = await rig.openPanel();
    await addWorkspace(panel, 'developer');
    const agent = panel.getByTestId('terminal-agent-select');
    await expect(agent.locator('option[value="codex"]')).toBeAttached();
    expect(readFileSync(rig.codexVersionProbe, 'utf8')).toBe('1.2.3');
    await agent.selectOption('codex');
    await panel.getByTestId('terminal-start').click();
    await expect.poll(() => termText(panel)).toContain('NPM-CODEX-READY');
  } finally {
    await rig.dispose();
  }
});

test('adds a workspace with its folder name and rescans a changed shell PATH', async () => {
  const rig = await startRig('rescan-agents', true);
  try {
    const panel = await rig.openPanel();
    await expect(panel.getByTestId('terminal-onboarding')).toBeVisible();
    await panel.getByTestId('terminal-workspace-select').selectOption('__add_workspace__');
    const name = panel.getByTestId('terminal-tab-ws-name');
    await expect(name).toHaveValue('');
    const fillsRow = await name.evaluate(input => input.getBoundingClientRect().width >= input.parentElement!.clientWidth - 1);
    expect(fillsRow).toBe(true);
    await panel.getByTestId('terminal-tab-ws-mode').selectOption('developer');
    await panel.getByTestId('terminal-tab-ws-submit').click();
    await expect(panel.getByTestId('terminal-workspace-select')).toContainText('project');

    await openSettings(panel, 'terminal');
    const agents = panel.getByTestId('terminal-detected-agents');
    await expect(agents).toContainText('1.2.3');
    const home = join(dirname(rig.ctlDir), 'home');
    const newBin = join(home, 'new-bin');
    mkdirSync(newBin);
    writeFileSync(join(newBin, 'codex'), "#!/bin/sh\nprintf 'codex-cli 9.9.9\\n'\n", { mode: 0o755 });
    const login = join(home, 'login-shell');
    const original = readFileSync(login, 'utf8');
    writeFileSync(login, original.replace("export PATH='", `export PATH='${newBin}:`));
    const pid = readFileSync(join(rig.ctlDir, 'host-pid'), 'utf8');
    await panel.getByTestId('terminal-refresh-agents').click();
    await expect(agents).toContainText('9.9.9');
    expect(readFileSync(join(rig.ctlDir, 'host-pid'), 'utf8')).toBe(pid);
  } finally {
    await rig.dispose();
  }
});

test('rejecting existing Claude settings leaves the assistant folder untouched', async () => {
  const rig = await startRig('existing-settings', true);
  try {
    const claude = join(rig.project, '.claude');
    mkdirSync(claude);
    const settings = join(claude, 'settings.json');
    const original = '{"permissions":{"allow":["Bash"]}}\n';
    writeFileSync(settings, original);
    const panel = await rig.openPanel();
    await addWorkspace(panel, 'assistant');
    await panel.getByTestId('terminal-agent-select').selectOption('claude');
    await panel.getByTestId('terminal-start').click();
    await expect(panel.getByTestId('terminal-error')).toContainText('빈 폴더를 선택하세요');
    expect(readdirSync(rig.project)).toEqual(['.claude']);
    expect(readdirSync(claude)).toEqual(['settings.json']);
    expect(readFileSync(settings, 'utf8')).toBe(original);
  } finally {
    await rig.dispose();
  }
});

test('renames a workspace and removes it from the list after its folder moves', async () => {
  const rig = await startRig('workspace-list');
  try {
    const panel = await rig.openPanel();
    await addWorkspace(panel, 'developer');
    await openSettings(panel, 'terminal');
    const row = panel.getByTestId('terminal-workspace-row');
    const folderContents = 'Keep this file';
    writeFileSync(join(rig.project, 'notes.txt'), folderContents);
    await row.getByRole('button', { name: '이름 변경' }).click();
    await row.getByRole('textbox', { name: '작업 공간 이름' }).fill('새 이름');
    await row.getByRole('button', { name: '저장' }).click();
    await expect(row).toContainText('새 이름');

    const moved = rig.project + '-moved';
    renameSync(rig.project, moved);
    await row.getByRole('button', { name: '폴더 열기' }).click();
    await expect(panel.getByTestId('terminal-workspaces').getByRole('alert')).toContainText('폴더가 더 이상 없습니다');
    await row.getByRole('button', { name: '삭제', exact: true }).click();
    await expect(row).toContainText('폴더와 그 안의 파일은 그대로 둡니다');
    await row.getByRole('button', { name: '목록에서 삭제' }).click();
    await expect(row).toHaveCount(0);
    expect(readFileSync(join(moved, 'notes.txt'), 'utf8')).toBe(folderContents);
  } finally {
    await rig.dispose();
  }
});

/** Where the helper keeps a developer workspace's records, found through the registry the helper wrote in its temp HOME. */
function seedDeveloperRecords(home: string): string {
  const support = join(home, 'Library', 'Application Support', 'Palinurus');
  const [record] = JSON.parse(readFileSync(join(support, 'workspaces.json'), 'utf8')) as { workspace_id: string }[];
  const dir = join(support, 'workspaces', record.workspace_id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'history.db'), 'records');
  return dir;
}

test('removing a developer workspace with the records box ticked deletes only Palinurus\'s records', async () => {
  const rig = await startRig('workspace-records');
  try {
    const panel = await rig.openPanel();
    await addWorkspace(panel, 'developer');
    const records = seedDeveloperRecords(rig.home);
    writeFileSync(join(rig.project, 'notes.txt'), 'Keep this file');
    await openSettings(panel, 'terminal');
    const row = panel.getByTestId('terminal-workspace-row');
    await row.locator('[data-testid^="terminal-ws-remove-"]').click();
    await row.getByTestId('terminal-ws-delete-data').check();
    await row.getByTestId('terminal-ws-edit-submit').click();
    await expect(row).toHaveCount(0);
    expect(existsSync(records)).toBe(false);
    expect(readFileSync(join(rig.project, 'notes.txt'), 'utf8')).toBe('Keep this file');
  } finally {
    await rig.dispose();
  }
});

test('removing a workspace under a running session shows no internal id, and deleting its records is refused', async () => {
  const rig = await startRig('workspace-in-use');
  try {
    const panel = await rig.openPanel();
    await startSession(panel);
    const records = seedDeveloperRecords(rig.home);
    await openSettings(panel, 'terminal');
    const row = panel.getByTestId('terminal-workspace-row');
    await row.locator('[data-testid^="terminal-ws-remove-"]').click();
    await expect(row).toContainText('실행 중인 세션은 계속 실행됩니다');
    await row.getByTestId('terminal-ws-delete-data').check();
    await row.getByTestId('terminal-ws-edit-submit').click();
    await expect(panel.getByTestId('terminal-workspaces').getByRole('alert')).toContainText('실행 중인 세션을 먼저 끝내야');
    expect(existsSync(records)).toBe(true);
    await expect(row).toHaveCount(1);

    await row.locator('[data-testid^="terminal-ws-remove-"]').click();
    await row.getByTestId('terminal-ws-edit-submit').click();
    await expect(row).toHaveCount(0);
    await panel.getByTestId('tab-terminal').click();
    const status = panel.getByTestId('terminal-status-bar');
    await expect(status).toContainText('삭제된 작업 공간');
    expect(await status.textContent()).not.toMatch(/[A-Z0-9]{26}/);
  } finally {
    await rig.dispose();
  }
});

test('a helper crash leaves the interruption and Resume available after reopening the panel', async () => {
  const rig = await startRig('helper-crash');
  try {
    let panel = await rig.openPanel();
    await startSession(panel);
    const pid = Number(readFileSync(join(rig.ctlDir, 'host-pid'), 'utf8'));
    process.kill(pid, 'SIGKILL');
    await expect(panel.getByTestId('terminal-exited')).toContainText('헬퍼가 멈춰 세션이 끝났습니다');
    await panel.close();
    panel = await rig.openPanel();
    await expect(panel.getByTestId('terminal-exited')).toContainText('헬퍼가 멈춰 세션이 끝났습니다');
    await panel.getByTestId('terminal-resume').click();
    await expect(panel.locator('.xterm-rows')).toContainText('FAKE-CLI-READY');
    await panel.getByTestId('terminal-stop').click();
    await expect(panel.getByTestId('terminal-stop-prompt')).toBeVisible();
    await panel.getByTestId('terminal-stop-confirm').click();
    await expect(panel.getByTestId('terminal-exited')).toContainText('세션을 끝냈습니다.');
    await panel.close();
    panel = await rig.openPanel();
    await expect(panel.getByTestId('terminal-exited')).toContainText('세션을 끝냈습니다.');
  } finally {
    await rig.dispose();
  }
});

test('the assistant start error identifies a refused local settings key', async () => {
  const rig = await startRig('local-settings', true);
  try {
    const claude = join(rig.project, '.claude');
    mkdirSync(claude);
    const settings = join(claude, 'settings.local.json');
    const original = '{"permissions":{"additionalDirectories":["/tmp"],"allow":["Read"]}}';
    writeFileSync(settings, original);
    const panel = await rig.openPanel();
    await addWorkspace(panel, 'assistant');
    await panel.getByTestId('terminal-agent-select').selectOption('claude');
    await panel.getByTestId('terminal-start').click();
    const error = panel.getByTestId('terminal-error');
    await expect(error).toContainText('.claude/settings.local.json');
    await expect(error).toContainText('permissions.additionalDirectories');
    expect(readdirSync(claude)).toEqual(['settings.local.json']);
    expect(readFileSync(settings, 'utf8')).toBe(original);
  } finally {
    await rig.dispose();
  }
});

test('panel -> service worker -> real helper -> PTY -> fake CLI: input is echoed and a panel resize reaches the PTY', async () => {
  const rig = await startRig('chain');
  try {
    const panel = await rig.openPanel();
    await startSession(panel);

    // A typed line travels panel -> SW -> helper -> PTY, and the fake CLI's answer travels back.
    await type(panel, 'say hello-chain');
    await expect.poll(() => termText(panel)).toContain('ECHO:hello-chain');

    // The PTY has the size the panel measured: rows match the xterm's row count.
    await type(panel, 'size');
    await expect.poll(async () => lastSize(await termText(panel))).not.toBeNull();
    const before = lastSize(await termText(panel))!;
    const rowElements = await panel.locator('.xterm-rows > div').count();
    expect(before.rows).toBe(rowElements);

    // Resizing the panel makes xterm refit and the resize message reaches the PTY (stty reads it from the PTY).
    await panel.setViewportSize({ width: 560, height: 520 });
    await expect.poll(async () => {
      await type(panel, 'size');
      await panel.waitForTimeout(400);
      const now = lastSize(await termText(panel));
      return now && (now.rows !== before.rows || now.cols !== before.cols) ? now : null;
    }, { timeout: 20_000 }).not.toBeNull();
    const after = lastSize(await termText(panel))!;
    expect(after.rows).toBeLessThan(before.rows);
    expect(after.cols).toBeGreaterThan(before.cols);
    expect(after.rows).toBe(await panel.locator('.xterm-rows > div').count());
  } finally {
    await rig.dispose();
  }
});

test('panel closed: the CLI keeps running, a browser call parks with a "!" badge, and reopening replays once, then goes live', async () => {
  test.setTimeout(150_000);
  const rig = await startRig('closed');
  const badge = () => rig.sw.evaluate(() => chrome.action.getBadgeText({}));
  try {
    const first = await rig.openPanel();
    await startSession(first);
    await type(first, 'mark BEFORE_CLOSE');
    await expect.poll(() => termText(first)).toContain('MARK:BEFORE_CLOSE');
    await type(first, 'tick');
    await expect.poll(() => termText(first)).toContain('TICK:');

    // Close the panel. The helper and the CLI go on; the service worker drops the output it cannot show.
    await first.close();
    rig.sendToCli('mark WHILE_CLOSED_1');

    // A tool call from the CLI's MCP side finds no panel: after M's 8 s grace it reports browser_waiting
    // on the session's control socket, the helper forwards it and the service worker raises the badge.
    expect(await badge()).not.toBe('!');
    rig.sendToCli('mcp get_page');
    await expect.poll(badge, { timeout: 30_000 }).toBe('!');
    rig.sendToCli('mark WHILE_CLOSED_2');

    // Reopen. The panel asks for a replay and then keeps showing live output.
    const second = await rig.openPanel();
    await expect.poll(() => termText(second), { timeout: 20_000 }).toContain('MARK:WHILE_CLOSED_2');
    const replayed = await termText(second);
    for (const marker of ['MARK:BEFORE_CLOSE', 'MARK:WHILE_CLOSED_1', 'MARK:WHILE_CLOSED_2', 'WAITING:']) {
      expect(countOf(replayed, marker), `${marker} appears once after the replay`).toBe(1);
    }
    expect(replayed.indexOf('MARK:BEFORE_CLOSE')).toBeLessThan(replayed.indexOf('MARK:WHILE_CLOSED_1'));
    expect(replayed.indexOf('MARK:WHILE_CLOSED_1')).toBeLessThan(replayed.indexOf('MARK:WHILE_CLOSED_2'));

    const tickNow = async () => Number(/TICK:(\d+)/.exec(await termText(second))?.[1] ?? 0);
    const tick = await tickNow();
    await expect.poll(tickNow, { timeout: 10_000 }).toBeGreaterThan(tick);
    rig.sendToCli('mark LIVE_AFTER_REOPEN');
    await expect.poll(() => termText(second)).toContain('MARK:LIVE_AFTER_REOPEN');

    // The panel is back, but the call is still parked: the badge stays until browser_resumed.
    expect(await badge()).toBe('!');
    // wait_user: M sees the panel's bridge again, sends browser_resumed, and replays the read-only call.
    rig.sendToCli('resume');
    await expect.poll(() => termText(second), { timeout: 40_000 }).toContain('RESUMED:');
    await expect.poll(badge, { timeout: 10_000 }).not.toBe('!');

    const finalText = await termText(second);
    for (const marker of ['MARK:BEFORE_CLOSE', 'MARK:WHILE_CLOSED_1', 'MARK:WHILE_CLOSED_2', 'MARK:LIVE_AFTER_REOPEN']) {
      expect(countOf(finalText, marker), `${marker} appears once at the end`).toBe(1);
    }
  } finally {
    await rig.dispose();
  }
});

test('reopening while the CLI prints: nothing is shown twice and nothing is lost between the replay and live output', async () => {
  test.setTimeout(180_000);
  const rig = await startRig('race');
  try {
    let panel = await rig.openPanel();
    await startSession(panel);
    for (let round = 1; round <= 6; round++) {
      // Output keeps arriving between the panel's replay request and the replay itself.
      rig.sendToCli('flood');
      await panel.waitForTimeout(600);
      await panel.close();
      await rig.target.waitForTimeout(300 + round * 150);
      panel = await rig.openPanel();
      // Tall enough that the rows around the replay boundary are still on screen when the flood stops.
      await panel.setViewportSize({ width: 420, height: 2400 });
      await expect.poll(() => termText(panel), { timeout: 20_000 }).toContain('SEQ:');
      await panel.waitForTimeout(700);
      rig.sendToCli('calm');
      await expect.poll(async () => countOf(await termText(panel), 'CALM:'), { timeout: 20_000 }).toBeGreaterThanOrEqual(1);
      const rows = await termRows(panel);
      const last = rows.findLastIndex((row) => row.startsWith('CALM:'));
      const total = Number(rows[last].slice('CALM:'.length));
      // The run of SEQ lines that ends at this round's CALM line.
      const seen: number[] = [];
      for (let i = last - 1; i >= 0 && rows[i].startsWith('SEQ:'); i--) seen.unshift(Number(rows[i].slice(4)));
      expect(seen.length, `round ${round}: lines from before and after the reopen are on screen`).toBeGreaterThan(20);
      expect(seen.at(-1), `round ${round}: the last line before CALM is the last one printed`).toBe(total);
      seen.forEach((n, i) => {
        if (i > 0) expect(n, `round ${round}: SEQ:${seen[i - 1]} is followed by SEQ:${n}`).toBe(seen[i - 1] + 1);
      });
    }
  } finally {
    await rig.dispose();
  }
});

test('classic Claude reads only its bound chat and can restart after Ctrl+C', async () => {
  const rig = await startRig('classic-claude', true);
  try {
    const panel = await rig.openPanel();
    await addWorkspace(panel, 'developer');
    await panel.getByTestId('terminal-agent-select').selectOption('claude');
    await panel.getByTestId('terminal-start').click();
    await expect.poll(() => termText(panel)).toContain('CLAUDE-READY');
    await panel.getByTestId('cli-chat').click();
    await expect(panel.getByTestId('cli-conversation')).toContainText('Bound Claude reply');
    await panel.getByTestId('cli-raw').click();
    await panel.keyboard.press('Control+c');
    await expect(panel.getByTestId('terminal-exited')).toContainText('읽기 전용');
    await panel.getByTestId('terminal-restart').click();
    await expect(panel.getByTestId('cli-raw')).toBeVisible();
    await expect.poll(() => termText(panel)).toContain('CLAUDE-READY');
    await panel.keyboard.type('hello');
    await panel.keyboard.press('Enter');
    await expect.poll(() => termText(panel)).toContain('INPUT-OK');
  } finally {
    await rig.dispose();
  }
});
