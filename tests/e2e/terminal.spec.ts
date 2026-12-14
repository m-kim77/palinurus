import { randomBytes } from 'node:crypto';
import type { PanelToSwMessage, SwToPanelMessage } from '../../src/lib/native/protocol';
import { expect, test } from './fixtures';
import { freePort, mcpClient, textOf } from './mcp-client';
import { startSite } from './servers';

let site: Awaited<ReturnType<typeof startSite>>;
test.beforeAll(async () => {
  site = await startSite();
});
test.afterAll(() => site.close());

test('Terminal tab renders xterm I/O and sends resize when the top drawer opens, closes, and resizes', async ({ context, extensionId }) => {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');

  const target = await context.newPage();
  await target.goto(site.url + '/');

  const panel = await context.newPage();
  // Intercept only the 'terminal' port so the real sidepanel/MCP bridge stay intact while the native helper is mocked.
  await panel.addInitScript(() => {
    const origConnect = chrome.runtime.connect.bind(chrome.runtime);
    const posted: unknown[] = [];
    const msgListeners = new Set<(msg: unknown) => void>();
    const discListeners = new Set<() => void>();
    let connected = false;

    const fakePort = {
      name: 'terminal',
      postMessage: (msg: unknown) => {
        posted.push(msg);
      },
      disconnect: () => {
        connected = false;
      },
      onMessage: {
        addListener: (fn: (msg: unknown) => void) => msgListeners.add(fn),
        removeListener: (fn: (msg: unknown) => void) => msgListeners.delete(fn),
        hasListener: (fn: (msg: unknown) => void) => msgListeners.has(fn),
      },
      onDisconnect: {
        addListener: (fn: () => void) => discListeners.add(fn),
        removeListener: (fn: () => void) => discListeners.delete(fn),
        hasListener: (fn: () => void) => discListeners.has(fn),
      },
    };

    chrome.runtime.connect = ((info?: chrome.runtime.ConnectInfo) => {
      if (info?.name === 'terminal') {
        connected = true;
        queueMicrotask(() => {
          for (const fn of msgListeners) fn({ kind: 'status', state: 'disconnected', session: null });
        });
        return fakePort as unknown as chrome.runtime.Port;
      }
      return origConnect(info as chrome.runtime.ConnectInfo);
    }) as typeof chrome.runtime.connect;

    const origContains = chrome.permissions?.contains?.bind(chrome.permissions);
    if (chrome.permissions) {
      chrome.permissions.contains = (async (perms: chrome.permissions.Permissions) => {
        if (perms.permissions?.includes('nativeMessaging')) return true;
        return origContains ? origContains(perms) : false;
      }) as typeof chrome.permissions.contains;
    }

    (window as unknown as Record<string, unknown>).__mockTerminal = {
      get connected() {
        return connected;
      },
      get posted() {
        return posted;
      },
      emit(msg: unknown) {
        for (const fn of msgListeners) fn(msg);
      },
    };
  });

  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  const tabId: number = await panel.evaluate(async (u) => {
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find((t) => t.url === u) ?? tabs.find((t) => t.url && !t.url.startsWith('chrome-extension://') && t.url !== 'about:blank');
    return tab!.id!;
  }, target.url());

  await panel.evaluate(
    (s) => chrome.storage.local.set({ settings: s }),
    {
      language: 'ko',
      terminal: { enabled: true },
      bridge: { enabled: true, port, token },
    },
  );
  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html?tabId=${tabId}`);
  await panel.setViewportSize({ width: 420, height: 760 });

  const posted = () =>
    panel.evaluate(() => (window as unknown as { __mockTerminal: { posted: PanelToSwMessage[] } }).__mockTerminal.posted);
  const emit = (msg: SwToPanelMessage) =>
    panel.evaluate((m) => (window as unknown as { __mockTerminal: { emit: (x: unknown) => void } }).__mockTerminal.emit(m), msg);

  // Open the Terminal tab (lazy-loaded)
  await expect(panel.getByTestId('tab-terminal')).toBeVisible();
  await panel.getByTestId('tab-terminal').click();
  await expect(panel.getByTestId('terminal-tab')).toBeVisible({ timeout: 10_000 });

  // Wait for auto-connect, then simulate helper hello + paginated workspaces
  await expect.poll(async () => (await posted()).some((m) => m.kind === 'connect')).toBe(true);
  await emit({
    kind: 'helper',
    message: {
      type: 'hello',
      version: '0.1.3',
      os: 'darwin',
      agents: [
        { id: 'claude', name: 'Claude Code', version: '1.0.0', tier: 'full' },
        { id: 'codex', name: 'Codex', version: '0.2.0', tier: 'experimental' },
      ],
    },
  });
  await emit({
    kind: 'helper',
    message: {
      type: 'workspaces',
      workspaces: [{ workspace_id: 'w1', mode: 'assistant', name: '이사 준비', last_used: '2026-12-14T00:00:00Z' }],
      seq: 0,
      done: false,
    },
  });
  await emit({
    kind: 'helper',
    message: {
      type: 'workspaces',
      workspaces: [{ workspace_id: 'w2', mode: 'developer', name: 'palinurus', last_used: '2026-12-14T01:00:00Z' }],
      seq: 1,
      done: true,
    },
  });

  await expect(panel.getByTestId('terminal-workspace-select')).toHaveValue('w1');
  // Assistant mode hides experimental Codex
  const assistantAgents = await panel.getByTestId('terminal-agent-select').locator('option').allTextContents();
  expect(assistantAgents.some((t) => t.includes('Claude Code'))).toBe(true);
  expect(assistantAgents.some((t) => t.includes('Codex'))).toBe(false);

  // Start the session
  await panel.getByTestId('terminal-start').click();
  await expect
    .poll(async () => (await posted()).find((m) => m.kind === 'helper' && m.message.type === 'start'))
    .toMatchObject({
      kind: 'helper',
      message: { type: 'start', workspace_id: 'w1', agent: 'claude', mcp: { port, token } },
    });

  const messages = await posted();
  const startIndex = messages.findIndex((m) => m.kind === 'helper' && m.message.type === 'start');
  expect(messages[startIndex - 1]).toMatchObject({
    kind: 'helper',
    message: {
      type: 'init_workspace', workspace_id: 'w1',
      tools: expect.arrayContaining([{ name: 'get_html', category: 'read' }, { name: 'get_console', category: 'raw' }]),
    },
  });
  const startMsg = messages[startIndex] as Extract<
    PanelToSwMessage,
    { kind: 'helper' }
  > & { message: { cols: number; rows: number } };
  const initialRows = startMsg.message.rows;
  expect(initialRows).toBeGreaterThan(5);

  await emit({ kind: 'helper', message: { type: 'started', session_id: 's-e2e', workspace_id: 'w1', agent: 'claude' } });
  await emit({
    kind: 'helper',
    message: { type: 'task_changed', session_id: 's-e2e', task_id: 't-1', title: '전입신고', status: 'running' },
  });
  await expect(panel.getByTestId('terminal-status-bar')).toContainText('Task: 전입신고');

  // Output from helper renders in xterm
  await emit({
    kind: 'helper',
    message: {
      type: 'event',
      session_id: 's-e2e',
      event: 'pty_output',
      data: Buffer.from('HELLO_E2E_TERMINAL\r\n', 'utf8').toString('base64'),
    },
  });
  await expect(panel.locator('.xterm-rows')).toContainText('HELLO_E2E_TERMINAL');

  // Keyboard input in xterm forwards as `input` messages
  await panel.locator('.xterm-helper-textarea').focus();
  await panel.keyboard.type('hi');
  await expect
    .poll(async () =>
      (await posted())
        .filter((m): m is { kind: 'helper'; message: { type: 'input'; session_id: string; data: string } } => m.kind === 'helper' && m.message.type === 'input')
        .map((m) => m.message.data)
        .join(''),
    )
    .toContain('hi');

  // Real MCP call triggers an approval card -> top drawer opens -> fit() shrinks rows -> resize sent
  const claude = await mcpClient('claude-code', port, token);
  try {
    await expect(panel.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
    const snap = textOf(await claude.callTool({ name: 'get_page', arguments: {} }));
    const pay = Number(/\[(\d+)\] button "Pay now"/.exec(snap)?.[1]);
    expect(pay).toBeGreaterThan(0);

    const resizes = async () =>
      (await posted())
        .filter((m): m is { kind: 'helper'; message: { type: 'resize'; session_id: string; cols: number; rows: number } } => m.kind === 'helper' && m.message.type === 'resize')
        .map((m) => ({ cols: m.message.cols, rows: m.message.rows }));

    const beforeDrawer = (await resizes()).length;
    const pendingClick = claude.callTool({ name: 'click', arguments: { ref: pay } });

    await expect(panel.getByTestId('terminal-drawer')).toBeVisible({ timeout: 15_000 });
    await expect(panel.getByTestId('terminal-drawer').getByTestId('bridge-confirm-bar')).toContainText('Pay now');
    await expect.poll(async () => (await resizes()).length).toBeGreaterThan(beforeDrawer);
    const afterOpen = (await resizes()).at(-1)!;
    expect(afterOpen.rows).toBeLessThan(initialRows);

    // Dismiss card -> top drawer closes -> fit() restores rows -> resize sent again
    const beforeClose = (await resizes()).length;
    await panel.getByTestId('bridge-confirm-deny').click();
    await pendingClick;
    await expect(panel.getByTestId('terminal-drawer')).toHaveCount(0);
    await expect.poll(async () => (await resizes()).length).toBeGreaterThan(beforeClose);
    const afterClose = (await resizes()).at(-1)!;
    expect(afterClose.rows).toBeGreaterThan(afterOpen.rows);

    // Panel resize also sends resize
    const beforeViewportResize = (await resizes()).length;
    await panel.setViewportSize({ width: 520, height: 520 });
    await expect.poll(async () => (await resizes()).length).toBeGreaterThan(beforeViewportResize);
  } finally {
    await claude.close();
  }

  // Stop session sends `stop`
  await panel.getByTestId('terminal-stop').click();
  await expect
    .poll(async () => (await posted()).some((m) => m.kind === 'helper' && m.message.type === 'stop' && m.message.session_id === 's-e2e'))
    .toBe(true);
});
