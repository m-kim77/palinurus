/**
 * The terminal tab with the real CLIs, nothing faked on the path:
 * panel -> service worker -> helper -> PTY -> Claude Code / Codex -> MCP -> panel -> page.
 *
 *   REAL_CLI=1 EXT_DIR=$PWD/dist-run npx playwright test real-cli
 *
 * It uses your own Claude Code and Codex logins and spends their usage. The helper runs with your real
 * HOME (the CLIs need their logins), so its workspaces.json and audit.jsonl are put back afterwards.
 * REAL_CLI_LOG=<file> keeps what the terminal showed at each step.
 */
import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { freePort } from './mcp-client';

test.skip(!process.env.REAL_CLI, 'set REAL_CLI=1 to run against the real Claude Code and Codex');

const EXT_DIR = process.env.EXT_DIR ?? join(import.meta.dirname, '../../dist');
const HELPER_SRC = join(import.meta.dirname, '../../helper');
const HOST_NAME = 'com.palinurus.helper';
const LOG = process.env.REAL_CLI_LOG;
const HELPER_DATA = join(homedir(), 'Library', 'Application Support', 'Palinurus');
const KEPT_FILES = ['workspaces.json', 'audit.jsonl'];
const PHONE = '010-7777-4242';

const PAGE = `<!doctype html><meta charset="utf-8"><title>Real CLI page</title>
<h1>Account settings</h1>
<p id="status">active</p>
<label for="phone">Phone</label> <input id="phone" name="contact_phone" type="tel">
<button id="delete" onclick="document.getElementById('status').textContent='deleted'">Delete account</button>`;

let root: string;
let helperBinary: string;
let server: Server;
let siteUrl: string;
const before = new Map<string, Buffer | null>();
let workspacesBefore: string[] | null = null;

test.beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'palinurus-real-cli-')));
  helperBinary = join(root, 'palinurus-helper');
  // The e2e tag only adds a folder chooser that needs no dialog; the claude and codex presets are the real ones.
  execFileSync('go', ['build', '-tags', 'e2e', '-o', helperBinary, '.'], { cwd: HELPER_SRC, stdio: 'inherit' });
  for (const name of KEPT_FILES) {
    const path = join(HELPER_DATA, name);
    before.set(name, existsSync(path) ? readFileSync(path) : null);
  }
  workspacesBefore = existsSync(join(HELPER_DATA, 'workspaces')) ? readdirSync(join(HELPER_DATA, 'workspaces')) : null;
  server = createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end(PAGE));
  const port = await freePort();
  await new Promise<void>((done) => server.listen(port, '127.0.0.1', done));
  siteUrl = `http://127.0.0.1:${port}/`;
});

test.afterAll(async () => {
  await new Promise((done) => server?.close(done));
  for (const [name, content] of before) {
    const path = join(HELPER_DATA, name);
    if (content) writeFileSync(path, content);
    else rmSync(path, { force: true });
  }
  // The task databases of the workspaces this run added.
  const workspaces = join(HELPER_DATA, 'workspaces');
  if (existsSync(workspaces)) {
    for (const id of readdirSync(workspaces)) if (!workspacesBefore?.includes(id)) rmSync(join(workspaces, id), { recursive: true, force: true });
    if (!workspacesBefore) rmSync(workspaces, { recursive: true, force: true });
  }
  rmSync(root, { recursive: true, force: true });
});

interface Rig {
  context: BrowserContext;
  target: Page;
  project: string;
  openPanel: () => Promise<Page>;
  dispose: () => Promise<void>;
}

async function startRig(name: string): Promise<Rig> {
  const dir = mkdtempSync(join(root, `${name}-`));
  const [userData, project, extDir] = ['user-data', 'project', 'ext'].map((n) => join(dir, n));
  for (const d of [userData, project]) mkdirSync(d);

  // nativeMessaging is optional and Chrome's prompt cannot be answered in automation: the test copy requires it.
  cpSync(EXT_DIR, extDir, { recursive: true });
  const manifestPath = join(extDir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.permissions = [...manifest.permissions, 'nativeMessaging'];
  manifest.optional_permissions = manifest.optional_permissions.filter((p: string) => p !== 'nativeMessaging');
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

  const wrapper = join(dir, 'host.sh');
  const exported = { HOME: homedir(), PATH: '/usr/bin:/bin:/usr/sbin:/sbin', PALINURUS_E2E_FOLDER: project };
  writeFileSync(wrapper, `#!/bin/sh\n${Object.entries(exported).map(([k, v]) => `export ${k}='${v}'`).join('\n')}\nexec '${helperBinary}' "$@"\n`);
  chmodSync(wrapper, 0o755);

  const context = await chromium.launchPersistentContext(userData, {
    channel: 'chromium',
    headless: !process.env.HEADED,
    viewport: { width: 1200, height: 800 },
    args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
  });
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker');
  const extensionId = new URL(sw.url()).host;
  mkdirSync(join(userData, 'NativeMessagingHosts'), { recursive: true });
  writeFileSync(
    join(userData, 'NativeMessagingHosts', `${HOST_NAME}.json`),
    JSON.stringify({ name: HOST_NAME, description: 'Palinurus real CLI', path: wrapper, type: 'stdio', allowed_origins: [`chrome-extension://${extensionId}/`] }),
  );

  const port = await freePort();
  const token = 'real-cli-token-' + Math.random().toString(16).slice(2).padEnd(24, '0');
  const target = await context.newPage();
  await target.goto(siteUrl);
  const probe = await context.newPage();
  await probe.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  const tabId: number = await probe.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)!.id!, target.url());
  await probe.evaluate((s) => chrome.storage.local.set({ settings: s }), { language: 'en', sessionScreen: false, terminal: { enabled: true }, bridge: { enabled: true, port, token } });
  await probe.close();

  return {
    context, target, project,
    openPanel: async () => {
      const panel = await context.newPage();
      await panel.goto(`chrome-extension://${extensionId}/sidepanel.html?tabId=${tabId}`);
      await panel.setViewportSize({ width: 560, height: 900 });
      await panel.getByTestId('tab-terminal').click();
      await expect(panel.getByTestId('terminal-tab')).toBeVisible({ timeout: 10_000 });
      return panel;
    },
    dispose: async () => {
      await context.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const termText = (panel: Page) =>
  panel.evaluate(() => [...document.querySelectorAll('.xterm-rows > div')].map((row) => row.textContent ?? '').filter((row) => row.trim() !== '').join('\n'));

function note(step: string, text: string) {
  if (LOG) appendFileSync(LOG, `\n===== ${step} =====\n${text}\n`);
}

async function press(panel: Page, key: string) {
  await panel.locator('.xterm-helper-textarea').focus();
  await panel.keyboard.press(key);
}

async function say(panel: Page, text: string) {
  await panel.locator('.xterm-helper-textarea').focus();
  await panel.keyboard.type(text, { delay: 5 });
  await panel.waitForTimeout(500);
  await panel.keyboard.press('Enter');
}

const TRUST = /trust (this|the) (folder|files)|Do you trust|Yes, I trust|Yes, proceed|allow Codex to work in this folder/i;
const CLI_ASKS = /Allow the \S+ MCP server to run tool|Do you want to (proceed|allow|make|run)|Allow this (tool|command)|Would you like to run|Approve\?|1\. Yes/i;

const CODEX_HOOK_REVIEW = /Hooks need review|hooks need review before/i;
const codexUpdatePrompt = (text: string) => /Update available/i.test(text) && /esc skip/i.test(text);
const codexPromptIsUnblocked = (text: string) =>
  !TRUST.test(text) && !CODEX_HOOK_REVIEW.test(text) && !codexUpdatePrompt(text);

/** What the CLI itself asked the user while a step ran: an assistant session must not ask for ordinary browser tools. */
interface Watch { cliAsked: string[] }

/**
 * Waits until `done` holds. A folder-trust question is answered with Enter; with answerCli, so is a
 * permission question of the CLI's own (each one is recorded in watch.cliAsked).
 */
async function until(panel: Page, step: string, done: (text: string) => boolean | Promise<boolean>, opts: { timeout?: number; watch?: Watch; answerCli?: boolean } = {}) {
  const deadline = Date.now() + (opts.timeout ?? 120_000);
  let text = '';
  let answered = '';
  while (Date.now() < deadline) {
    text = await termText(panel);
    if (await done(text)) {
      note(step + ' (ok)', text);
      return text;
    }
    if (TRUST.test(text) && answered !== text) {
      answered = text;
      note(step + ' (folder trust question, answered yes)', text);
      // Claude Code puts the cursor on "No, exit" for a folder that pre-approves tools and declares hooks.
      if (/❯\s*No, exit/.test(text)) await press(panel, 'ArrowDown');
      await press(panel, 'Enter');
    } else if (codexUpdatePrompt(text) && answered !== text) {
      // Codex offers its own update at start when a newer release exists. Esc skips: the test never installs anything.
      answered = text;
      note(step + ' (Codex offered an update, skipped with Esc)', text);
      await press(panel, 'Escape');
    } else if (CODEX_HOOK_REVIEW.test(text) && answered !== text) {
      // Codex sees the user's own hooks as new in the session's temporary CODEX_HOME. Esc skips: the test runs without them.
      answered = text;
      note(step + ' (Codex asked to review hooks, skipped with Esc)', text);
      await press(panel, 'Escape');
    } else if (CLI_ASKS.test(text) && answered !== text) {
      opts.watch?.cliAsked.push(text);
      note(step + ' (the CLI asked for permission)', text);
      if (opts.answerCli) {
        answered = text;
        await press(panel, 'Enter');
      }
    }
    await panel.waitForTimeout(1000);
  }
  note(step + ' (TIMED OUT)', text);
  throw new Error(`${step}: timed out. The terminal showed:\n${text}`);
}

async function startSession(panel: Page, mode: 'assistant' | 'developer', agent: string) {
  await expect(panel.getByTestId('terminal-setup')).toBeVisible({ timeout: 30_000 });
  await panel.getByTestId('terminal-workspace-select').selectOption('__add_workspace__');
  await panel.getByTestId('terminal-tab-ws-name').fill(`real ${mode}`);
  await panel.getByTestId('terminal-tab-ws-mode').selectOption(mode);
  await panel.getByTestId('terminal-tab-ws-submit').click();
  await expect(panel.getByTestId('terminal-workspace-select')).toContainText(`real ${mode}`);
  await panel.getByTestId('terminal-agent-select').selectOption(agent);
  await panel.getByTestId('terminal-start').click();
  await expect(panel.locator('.xterm-rows')).toBeVisible({ timeout: 30_000 });
}

test('Claude Code, assistant workspace: risky click card, personal fill, close and reopen, Resume', async () => {
  test.setTimeout(20 * 60_000);
  const rig = await startRig('claude');
  const watch: Watch = { cliAsked: [] };
  try {
    let panel = await rig.openPanel();
    await startSession(panel, 'assistant', 'claude');
    await until(panel, 'claude starts', (t) => /\? for shortcuts|bypass permissions|esc to interrupt|Try "/.test(t) && !TRUST.test(t), { timeout: 90_000 });

    // The guard and the settings Palinurus generates are in the folder the session runs in.
    expect(existsSync(join(rig.project, '.claude', 'settings.json'))).toBe(true);
    expect(existsSync(join(rig.project, '.claude', 'hooks', 'guard'))).toBe(true);

    // 1. A risky click: the CLI does not ask (browser actions are pre-allowed), Palinurus does.
    await say(panel, 'Use the palinurus browser tools: call get_page, then click the button named "Delete account" with the click tool. When the click tool has returned, reply with the single word CLICKDONE and nothing else.');
    const card = panel.getByTestId('bridge-confirm-bar');
    await until(panel, 'risky click card', () => card.isVisible(), { timeout: 180_000, watch });
    await expect(card).toContainText('Delete account');
    await expect(rig.target.locator('#status')).toHaveText('active');
    await panel.waitForTimeout(1200); // the card ignores clicks for a moment after it appears
    await panel.getByTestId('bridge-confirm-allow').click();
    await expect(rig.target.locator('#status')).toHaveText('deleted', { timeout: 30_000 });
    await until(panel, 'click reported', (t) => /CLICKDONE(?!\s*and nothing)/.test(t.split('nothing else.').pop() ?? ''), { timeout: 120_000, watch });

    // 2. Personal information: asked in a card, filled without the value reaching the terminal.
    await say(panel, 'Now call ask_user_info for one item (label "Phone", type "phone", why "order contact"), then put the answer into the Phone field of the page with fill_personal. Do not ask me in chat. When fill_personal has returned, reply with the single word FILLDONE and nothing else.');
    const ask = panel.getByTestId('terminal-drawer').getByTestId('personal-card');
    await until(panel, 'personal card', () => ask.isVisible(), { timeout: 180_000, watch });
    await ask.getByTestId('personal-answer-0').fill(PHONE);
    await ask.getByTestId('personal-continue').click();
    const fillCard = panel.getByTestId('personal-fill');
    await until(panel, 'phone filled', async () => {
      if (await fillCard.isVisible()) await panel.getByTestId('personal-allow').click();
      return (await rig.target.locator('#phone').inputValue()) === PHONE;
    }, { timeout: 180_000, watch });
    await until(panel, 'fill reported', (t) => (t.split('nothing else.').pop() ?? '').includes('FILLDONE'), { timeout: 120_000, watch });

    // 3. The value stays out of what the model reads afterwards.
    await say(panel, 'Call get_page once more and tell me in one short sentence what the Phone field shows. End your reply with the word READDONE.');
    const afterRead = await until(panel, 'page read back', (t) => (t.split('READDONE.').pop() ?? '').includes('READDONE'), { timeout: 180_000, watch });
    expect(afterRead).not.toContain(PHONE);
    expect(afterRead.replace(/\D/g, '')).not.toContain(PHONE.replace(/\D/g, ''));

    // 4. Close the panel and open it again: the session is still there and still answers.
    await panel.close();
    await rig.target.waitForTimeout(3000);
    panel = await rig.openPanel();
    await until(panel, 'replay after reopen', (t) => t.includes('READDONE'), { timeout: 60_000 });
    await say(panel, 'Reply with ANSWER= followed by the result of 17 times 3, and nothing else.');
    await until(panel, 'live after reopen', (t) => t.includes('ANSWER=51'), { timeout: 120_000, watch });

    // 5. Stop, then Resume: the CLI continues the same conversation.
    await panel.getByTestId('terminal-stop').click();
    const keep = panel.getByTestId('terminal-stop-keep');
    await expect(panel.getByTestId('terminal-exited').or(keep)).toBeVisible({ timeout: 30_000 });
    if (await keep.isVisible()) await keep.click();
    await expect(panel.getByTestId('terminal-exited')).toBeVisible({ timeout: 30_000 });
    await panel.getByTestId('terminal-resume').click();
    await until(panel, 'claude resumes', (t) => /\? for shortcuts|esc to interrupt|ANSWER=51/.test(t) && !TRUST.test(t), { timeout: 90_000 });
    await say(panel, 'What number did you compute for me a moment ago? Reply with PREVIOUS= followed by that number, and nothing else.');
    await until(panel, 'resumed conversation remembers', (t) => t.includes('PREVIOUS=51'), { timeout: 120_000, watch });

    note('CLI permission questions during the assistant session', watch.cliAsked.length ? watch.cliAsked.join('\n-----\n') : '(none)');
    expect(watch.cliAsked, 'the CLI asked for permission for a pre-allowed browser tool').toEqual([]);
  } finally {
    await rig.dispose();
  }
});

test('Codex, developer workspace: starts, reaches the browser tools and reads the page', async () => {
  test.setTimeout(10 * 60_000);
  const rig = await startRig('codex');
  const watch: Watch = { cliAsked: [] };
  try {
    const panel = await rig.openPanel();
    await startSession(panel, 'developer', 'codex');
    await until(panel, 'codex starts', (t) => /send|context left|\? for shortcuts|Ask Codex|To get started/i.test(t) && codexPromptIsUnblocked(t), { timeout: 90_000 });
    // Update and hook prompts can arrive after the first screen and intercept input.
    await panel.waitForTimeout(8000);
    await until(panel, 'codex is ready for a prompt', codexPromptIsUnblocked, { timeout: 30_000 });
    // A developer workspace gets no Palinurus files.
    expect(existsSync(join(rig.project, '.claude'))).toBe(false);

    await say(panel, 'Call the palinurus MCP tool get_page and reply with TITLE= followed by the page heading (the h1 text), and nothing else.');
    await until(panel, 'codex reads the page', (t) => /TITLE=\s*Account settings/.test(t), { timeout: 240_000, watch, answerCli: true });
    note('CLI permission questions during the Codex session', watch.cliAsked.length ? watch.cliAsked.join('\n-----\n') : '(none)');
  } finally {
    await rig.dispose();
  }
});
