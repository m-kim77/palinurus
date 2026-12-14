import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { test, expect } from './fixtures';
import { freePort, textOf } from './mcp-client';
import { startSite } from './servers';

test('ask_user_info keeps one Go MCP call open for two minutes and fills without disclosing the answer', async ({ openPanel }) => {
  test.setTimeout(200_000);
  const site = await startSite();
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const client = new Client({ name: 'personal-e2e', version: '1' });
  try {
    const { page, target } = await openPanel(site.url + '/', { terminal: { enabled: true }, bridge: { enabled: true, port, token } });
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
          postMessage(msg: { message?: { type: string } }) {
            if (msg.message?.type === 'audit') (window as any).__audit = msg.message;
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
    const progress: number[] = [];
    const start = Date.now();
    const call = client.callTool({ name: 'ask_user_info', arguments: { items: [{ label: 'Email', type: 'email', why: 'Delivery updates' }] } },
      undefined, { timeout: 60_000, resetTimeoutOnProgress: true, onprogress: p => progress.push(p.progress) });
    const card = page.getByTestId('terminal-drawer').getByTestId('personal-card');
    await expect(card).toBeVisible();
    await expect(card.getByTestId('personal-storage')).toHaveValue('session');
    await expect(card.getByRole('checkbox')).not.toBeChecked();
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
    const fill = textOf(await client.callTool({ name: 'fill_personal', arguments: { fields: [{ field_id, ref }] } }));
    expect(fill).toContain('Screenshots');
    expect(fill).not.toContain(privateEmail);
    await expect(target.locator('input')).toHaveValue(privateEmail);
    expect(await page.evaluate(() => (window as any).__audit)).toEqual({
      type: 'audit', action: 'fill_personal', workspace_id: 'w', session_id: 'test', details: { field_id, site: site.url },
    });
    expect(textOf(await client.callTool({ name: 'get_page', arguments: {} }))).not.toContain(privateEmail);
    const closing = client.callTool({ name: 'ask_user_info', arguments: { items: [{ label: 'Name', type: 'name', why: 'Delivery' }] } });
    await expect(page.getByTestId('personal-card')).toBeVisible();
    await page.close();
    expect(textOf(await closing)).toContain('패널 닫힘');
  } finally {
    await client.close();
    await site.close();
  }
});
