import { randomBytes } from 'node:crypto';
import { terminalNotificationKey } from '../../src/lib/native/notifications';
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
      showDevtools: true,
      sessionScreen: false,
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
        { id: 'fake-cli', name: 'Fake CLI', version: 'e2e', tier: 'experimental', modes: ['developer'] },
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
  await expect(panel.getByTestId('terminal-onboarding')).toContainText('에이전트를 선택하세요');
  // The folder's mode is a chip on the start bar; its description unfolds on a click.
  await panel.getByTestId('terminal-workspace-mode-hint').click();
  await expect(panel.getByTestId('terminal-workspace-mode-detail')).toContainText('운영체제 수준으로 보호');
  await panel.getByTestId('terminal-workspace-mode-hint').click();
  await panel.getByTestId('terminal-start-options').click();
  await expect(panel.getByTestId('terminal-view-mode-hint')).toContainText('접힌 그룹');
  await panel.getByTestId('terminal-tab-view-mode').selectOption('view');
  await expect(panel.getByTestId('terminal-view-mode-hint')).toContainText('앞으로 가져옵니다');

  const workspaceName = panel.getByTestId('terminal-tab-ws-name');
  await panel.getByTestId('terminal-workspace-select').selectOption('__add_workspace__');
  await workspaceName.fill('유지할 이름');
  await panel.getByTestId('terminal-tab-ws-submit').click();
  await emit({ kind: 'helper', message: { type: 'workspace_add_cancelled' } });
  await expect(workspaceName).toHaveValue('유지할 이름');
  await expect(panel.getByTestId('terminal-tab-ws-submit')).toBeEnabled();
  await expect(panel.getByTestId('terminal-error')).toHaveCount(0);
  await panel.getByTestId('terminal-add-ws-cancel').click();
  // Assistant mode follows the adapter's declared modes, not the tier: experimental Codex stays, the developer-only CLI goes.
  const assistantAgents = await panel.getByTestId('terminal-agent-select').locator('option').allTextContents();
  expect(assistantAgents.some((t) => t.includes('Claude Code'))).toBe(true);
  expect(assistantAgents.some((t) => t.includes('Codex'))).toBe(true);
  expect(assistantAgents.some((t) => t.includes('Fake CLI'))).toBe(false);

  // A chosen CLI that cannot run in assistant mode is reported, not swapped for another one.
  await panel.getByTestId('terminal-workspace-select').selectOption('w2');
  await panel.getByTestId('terminal-agent-select').selectOption('fake-cli');
  await panel.getByTestId('terminal-workspace-select').selectOption('w1');
  await expect(panel.getByTestId('terminal-agent-unsupported')).toContainText('이 CLI는 비서 모드를 지원하지 않습니다');
  await expect(panel.getByTestId('terminal-agent-select')).toHaveValue('');
  await panel.getByTestId('terminal-agent-select').selectOption('claude');
  await expect(panel.getByTestId('terminal-agent-unsupported')).toHaveCount(0);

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
  await expect(panel.getByTestId('terminal-start')).toBeDisabled();
  await expect(panel.getByTestId('terminal-start')).toHaveText('시작 중…');
  await emit({ kind: 'helper', message: { type: 'exit', session_id: 'unrelated', code: 0 } });
  await expect(panel.getByTestId('terminal-start')).toBeDisabled();

  await emit({ kind: 'helper', message: { type: 'started', session_id: 's-e2e', workspace_id: 'w1', agent: 'claude' } });
  await expect(panel.locator('.xterm-helper-textarea')).toBeFocused();
  await panel.getByTestId('tab-chat').click();
  const windowId = await panel.evaluate(async () => (await chrome.windows.getCurrent()).id!);
  await panel.evaluate(key => chrome.storage.session.set({ [key]: 's-e2e' }), terminalNotificationKey(windowId));
  await expect(panel.getByTestId('tab-terminal')).toHaveAttribute('aria-selected', 'true');
  await expect(panel.locator('.xterm-helper-textarea')).toBeFocused();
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
    await expect(panel.getByTestId('bridge-confirm-target')).toHaveText(`T1 · ${new URL(target.url()).host}`);
    await expect(panel.getByTestId('bridge-confirm-pay-note')).toHaveText('결제·구매 버튼은 항상 매번 묻습니다.');
    await expect.poll(async () => (await resizes()).length).toBeGreaterThan(beforeDrawer);
    const afterOpen = (await resizes()).at(-1)!;
    expect(afterOpen.rows).toBeLessThan(initialRows);

    // Dismiss card -> top drawer closes -> fit() restores rows -> resize sent again
    const beforeClose = (await resizes()).length;
    await panel.getByTestId('bridge-confirm-deny').click();
    await pendingClick;
    await expect(panel.getByTestId('terminal-drawer')).toHaveCount(0);
    await expect(panel.locator('.xterm-helper-textarea')).toBeFocused();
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

  // Stopping asks once, including when no agent-opened tabs exist.
  await panel.getByTestId('terminal-stop').click();
  await expect(panel.getByTestId('terminal-stop-prompt')).toBeVisible();
  expect((await posted()).some((m) => m.kind === 'helper' && m.message.type === 'stop')).toBe(false);
  await panel.getByTestId('terminal-stop-confirm').click();
  await expect
    .poll(async () => (await posted()).some((m) => m.kind === 'helper' && m.message.type === 'stop' && m.message.session_id === 's-e2e'))
    .toBe(true);
  await emit({ kind: 'helper', message: { type: 'exit', session_id: 's-e2e', code: 129, user_stopped: true } });
  await expect(panel.getByTestId('terminal-exited')).toContainText('세션을 끝냈습니다.');

  await emit({ kind: 'helper', message: { type: 'hello', version: '0.1.2', os: 'darwin', agents: [] } });
  const mismatch = panel.getByTestId('terminal-tab-version-mismatch');
  await expect(mismatch).toContainText('확장 0.1.3 · 헬퍼 0.1.2');
  await expect(mismatch).toContainText('install.sh');

  for (const { width, language, label } of [
    { width: 400, language: 'ko', label: '개발자 도구' },
    { width: 360, language: 'en', label: 'Terminal' },
  ]) {
    await panel.setViewportSize({ width, height: 760 });
    await panel.evaluate(async lang => {
      const { settings } = await chrome.storage.local.get('settings');
      await chrome.storage.local.set({ settings: { ...settings, language: lang } });
    }, language);
    await expect(panel.getByRole('tab', { name: label })).toBeVisible();
    const tabs = panel.getByRole('tab');
    await expect.poll(() => tabs.evaluateAll(items => items.every(item => item.scrollWidth <= item.clientWidth))).toBe(true);
  }
});
