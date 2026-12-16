import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { test, expect, openSettings, type Panel } from './fixtures';
import { freePort, textOf } from './mcp-client';
import { startSite } from './servers';

type OpenPanel = (targetUrl: string, settings?: object) => Promise<Panel>;

async function withTerminal(openPanel: OpenPanel, run: (panel: Panel, client: Client, url: string) => Promise<void>) {
  const site = await startSite();
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const client = new Client({ name: 'personal-e2e', version: '1' });
  try {
    const panel = await openPanel(site.url + '/', { terminal: { enabled: true }, bridge: { enabled: true, port, token } });
    const { page } = panel;
    // Only the native terminal port is simulated. MCP stdio, WebSocket, panel, vault and page are real.
    await page.addInitScript(() => {
      const connect = chrome.runtime.connect.bind(chrome.runtime);
      chrome.runtime.connect = ((info?: chrome.runtime.ConnectInfo) => {
        if (info?.name !== 'terminal') return connect(info!);
        return {
          onMessage: { addListener(fn: (m: unknown) => void) {
            queueMicrotask(() => {
              fn({ kind: 'helper', message: { type: 'hello', version: '0.1.3', os: 'darwin', agents: [], session: { session_id: 'test', workspace_id: 'w', agent: 'claude' } } });
              fn({ kind: 'helper', message: { type: 'workspaces', workspaces: [{ workspace_id: 'w', mode: 'assistant', name: 'Test', last_used: '' }] } });
            });
          }, removeListener() {} },
          onDisconnect: { addListener() {}, removeListener() {} },
          postMessage(msg: { kind?: string; event?: unknown }) {
            // Audit events go to the service worker queue as { kind: 'audit', event } since 0ee04fc.
            if (msg.kind === 'audit') (window as any).__audit = msg.event;
          }, disconnect() {},
        } as unknown as chrome.runtime.Port;
      }) as typeof chrome.runtime.connect;
    });
    await page.reload();
    await page.getByTestId('tab-terminal').click();
    await client.connect(new StdioClientTransport({
      command: 'go', args: ['run', '.', 'mcp'], cwd: join(import.meta.dirname, '../../helper'),
      env: { ...getDefaultEnvironment(), PALINURUS_TOKEN: token, PALINURUS_PORT: String(port), PALINURUS_SESSION_ID: 'test' },
    }));
    await expect(page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 30_000 });
    await expect.poll(async () => (await client.listTools()).tools.map(t => t.name)).toContain('ask_user_info');
    await run(panel, client, site.url);
  } finally {
    await client.close();
    await site.close();
  }
}

test('ask_user_info keeps one Go MCP call open for two minutes and fills without disclosing the answer', async ({ openPanel }) => {
  test.setTimeout(200_000);
  await withTerminal(openPanel, async ({ page, target }, client, url) => {
    const progress: number[] = [];
    const start = Date.now();
    const call = client.callTool({ name: 'ask_user_info', arguments: { items: [{ label: 'Email', type: 'email', why: 'Delivery updates' }] } },
      undefined, { timeout: 60_000, resetTimeoutOnProgress: true, onprogress: p => progress.push(p.progress) });
    const card = page.getByTestId('terminal-drawer').getByTestId('personal-card');
    await expect(card).toBeVisible();
    await expect(card.getByTestId('personal-storage')).toHaveValue('session');
    await expect(card.getByRole('checkbox')).not.toBeChecked();
    await expect(card.getByTestId('personal-site')).toContainText(url);
    await page.waitForTimeout(120_000);
    const privateEmail = 'private+canary@example.test';
    await card.getByTestId('personal-answer-0').fill(privateEmail);
    await card.getByTestId('personal-continue').click();
    const answer = textOf(await call);
    expect(Date.now() - start).toBeGreaterThanOrEqual(120_000);
    expect(progress.length).toBeGreaterThanOrEqual(7);
    expect(answer).not.toContain(privateEmail);
    const field_id = JSON.parse(answer).fields[0].field_id;
    await expect(card).toHaveCount(0);
    await page.reload();
    await expect(page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
    expect(textOf(await client.callTool({ name: 'list_personal', arguments: {} }))).toContain(field_id);
    await target.evaluate(() => { document.body.innerHTML = '<input aria-label="Delivery email">'; });
    const snap = textOf(await client.callTool({ name: 'get_page', arguments: {} }));
    const ref = Number(/\[(\d+)\] [^\n]*Delivery email/.exec(snap)?.[1]);
    expect(ref).toBeGreaterThan(0);
    const filling = client.callTool({ name: 'fill_personal', arguments: { fields: [{ field_id, ref }] } });
    // The ask card already granted this site: no second approval card.
    const fill = textOf(await filling);
    await expect(page.getByTestId('personal-fill')).toHaveCount(0);
    expect(fill).toContain('Screenshots');
    expect(fill).not.toContain(privateEmail);
    await expect(target.locator('input')).toHaveValue(privateEmail);
    expect(await page.evaluate(() => (window as any).__audit)).toEqual({
      type: 'audit', action: 'fill_personal', workspace_id: 'w', session_id: 'test', details: { field_id, site: url },
    });
    expect(textOf(await client.callTool({ name: 'get_page', arguments: {} }))).not.toContain(privateEmail);
    // Simulate the native host's session wipe, then reopen the panel on the same document.
    await target.evaluate(() => {
      document.body.append(document.querySelector('input')!.value.toUpperCase());
      history.pushState({}, '', '#delivery');
    });
    expect(await target.evaluate(() => (window as any).__bpPersonalMasks)).toBeUndefined();
    await page.evaluate(() => chrome.storage.session.remove('terminalSessionValues'));
    await page.reload();
    await expect(page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
    expect(textOf(await client.callTool({ name: 'list_personal', arguments: {} }))).toBe('[]');
    const echoed = textOf(await client.callTool({ name: 'get_page_text', arguments: {} }));
    expect(echoed.toLowerCase()).not.toContain(privateEmail);
    expect(echoed).toContain('••••');
    const closing = client.callTool({ name: 'ask_user_info', arguments: { items: [{ label: 'Name', type: 'name', why: 'Delivery' }] } });
    await expect(page.getByTestId('personal-card')).toBeVisible();
    await page.close();
    expect(textOf(await closing)).toContain('패널 닫힘');
  });
});

test('create a vault in the drawer, edit its metadata, unlock during fill and delete the field', async ({ openPanel }) => {
  await withTerminal(openPanel, async ({ page, target }, client) => {
    const ask = client.callTool({ name: 'ask_user_info', arguments: { items: [{ label: 'Mobile', type: 'phone', why: 'Delivery' }] } });
    const phone = '010-1234-6754';
    const personalCard = page.getByTestId('personal-card');
    const input = personalCard.getByTestId('personal-answer-0');
    await expect(input).toHaveAttribute('type', 'text');
    await expect(input).toHaveCSS('-webkit-text-security', 'disc');
    await input.focus();
    const ime = await page.context().newCDPSession(page);
    await ime.send('Input.imeSetComposition', { text: '한글', selectionStart: 2, selectionEnd: 2 });
    await ime.send('Input.insertText', { text: '한글' });
    await expect(input).toHaveValue('한글');
    await ime.detach();
    await input.fill(phone);
    await personalCard.getByRole('button', { name: '보기', exact: true }).click();
    await expect(input).toHaveCSS('-webkit-text-security', 'none');
    await page.getByTestId('personal-storage').selectOption('vault');
    await page.getByTestId('personal-continue').click();
    await page.getByTestId('bridge-vault-unlock-cancel').click();
    await expect(input).toHaveValue(phone);
    await expect(input).toHaveCSS('-webkit-text-security', 'disc');
    await expect(page.getByTestId('personal-storage')).toHaveValue('vault');
    await page.getByTestId('personal-continue').click();
    const unlock = async () => {
      await page.getByTestId('bridge-vault-unlock-password').fill('vault-test-password');
      await page.getByTestId('bridge-vault-unlock-submit').click();
    };
    await unlock();
    const answer = textOf(await ask);
    expect(answer).not.toContain(phone);
    const field_id = JSON.parse(answer).fields[0].field_id;
    await openSettings(page, 'vault');
    const row = page.getByTestId('personal-entry');
    await expect(row).toContainText('Mobile');
    await row.getByText('수정').click();
    await page.getByTestId('personal-label').fill('Work mobile');
    await page.getByTestId('personal-save').click();
    await expect(row).toContainText('Work mobile');
    await page.getByTestId('vault-lock-btn').click();
    await expect(page.getByTestId('vault-unlock-btn')).toBeVisible();
    const list = textOf(await client.callTool({ name: 'list_personal', arguments: {} }));
    expect(list).toContain('Work mobile');
    expect(list).not.toContain(phone);
    await target.evaluate(() => { document.body.innerHTML = '<input aria-label="Mobile">'; });
    const snap = textOf(await client.callTool({ name: 'get_page', arguments: {} }));
    const ref = Number(/\[(\d+)\] [^\n]*Mobile/.exec(snap)?.[1]);
    expect(ref).toBeGreaterThan(0);
    const fill = client.callTool({ name: 'fill_personal', arguments: { fields: [{ field_id, ref }] } });
    await unlock();
    await expect(page.getByTestId('personal-fill')).toHaveCount(0);
    expect(textOf(await fill)).toContain('Work mobile');
    await expect(target.locator('input')).toHaveValue(phone);
    // Switch the site back to "ask first" in settings: the next fill asks again.
    await openSettings(page, 'vault');
    await page.getByTestId('personal-ask-again').click();
    await expect(page.getByTestId('personal-allowed-site')).toHaveCount(0);
    await target.evaluate(() => { document.body.innerHTML = '<input aria-label="Mobile">'; });
    const snap2 = textOf(await client.callTool({ name: 'get_page', arguments: {} }));
    // The page is rebuilt the same way, so the field keeps its ref; its line now reads as masked, which is the point.
    const ref2 = ref;
    expect(snap2).toContain(`[${ref2}] `);
    const again = client.callTool({ name: 'fill_personal', arguments: { fields: [{ field_id, ref: ref2 }] } });
    const approval = page.getByTestId('personal-fill');
    await expect(approval).toContainText('Work mobile');
    await expect(approval).not.toContainText(phone);
    await page.getByTestId('personal-deny').click();
    expect(textOf(await again)).toContain('declined');
    await expect(target.locator('input')).toHaveValue('');
    const retry = () => client.callTool({ name: 'fill_personal', arguments: { fields: [{ field_id, ref: ref2 }] } });
    const accepted = retry();
    await approval.getByRole('checkbox').check();
    await page.getByTestId('personal-allow').click();
    expect(textOf(await accepted)).toContain('Work mobile');
    expect(textOf(await retry())).toContain('Work mobile');
    await expect(target.locator('input')).toHaveValue(phone);
    await target.evaluate(() => { document.body.append(document.querySelector('input')!.value); });
    await page.reload();
    await expect(page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
    const echo = textOf(await client.callTool({ name: 'get_page_text', arguments: {} }));
    expect(echo).not.toContain(phone);
    expect(echo).toContain('••••');
    await openSettings(page, 'vault');
    await row.getByRole('button', { name: '삭제', exact: true }).click();
    const confirmDelete = row.getByRole('alertdialog');
    await expect(confirmDelete).toContainText('“Work mobile” 항목을 삭제할까요?');
    await confirmDelete.getByRole('button', { name: '취소', exact: true }).click();
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: '삭제', exact: true }).click();
    await confirmDelete.getByRole('button', { name: '삭제', exact: true }).click();
    await expect(row).toHaveCount(0);
    expect(textOf(await client.callTool({ name: 'list_personal', arguments: {} }))).toBe('[]');
  });
});
