import { randomBytes } from 'node:crypto';
import type { SwToPanelMessage } from '../../src/lib/native/protocol';
import { expect, test } from './fixtures';
import { freePort, helperMcpClient, textOf } from './mcp-client';
import { startSite } from './servers';

// The helper's proof secret of the session "s-bg", and one another session (a sibling) holds.
const SECRET = randomBytes(32).toString('hex');
const SIBLING_SECRET = randomBytes(32).toString('hex');

let site: Awaited<ReturnType<typeof startSite>>;
test.beforeAll(async () => {
  site = await startSite();
});
test.afterAll(() => site.close());

test('background mode collapses Pilot group, updates static labels/colors, supports debugger & screenshot while collapsed, and cleans up agent tabs with last-tab exception', async ({
  context,
  extensionId,
}) => {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');

  const target = await context.newPage();
  await target.goto(site.url + '/');

  const panel = await context.newPage();
  // Mock only the 'terminal' native messaging port so the real side panel, tab groups, and MCP bridge run live.
  await panel.addInitScript(() => {
    const origConnect = chrome.runtime.connect.bind(chrome.runtime);
    const posted: unknown[] = [];
    const msgListeners = new Set<(msg: unknown) => void>();
    const discListeners = new Set<() => void>();

    const fakePort = {
      name: 'terminal',
      postMessage: (msg: unknown) => posted.push(msg),
      disconnect: () => {},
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
      get posted() {
        return posted;
      },
      emit(msg: unknown) {
        for (const fn of msgListeners) fn(msg);
      },
    };
  });

  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  const [targetTabId, panelTabId] = await panel.evaluate(async (u) => {
    const all = await chrome.tabs.query({});
    const t = all.find((x) => x.url === u)!;
    const p = all.find((x) => x.url?.includes('/sidepanel.html'))!;
    return [t.id!, p.id!] as const;
  }, target.url());

  await panel.evaluate(
    (s) => chrome.storage.local.set({ settings: s }),
    {
      language: 'ko',
      sessionScreen: false,
      terminal: { enabled: true, viewMode: 'background' },
      bridge: { enabled: true, port, token },
    },
  );
  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html?tabId=${targetTabId}`);
  await panel.setViewportSize({ width: 420, height: 760 });

  const emit = (msg: SwToPanelMessage) =>
    panel.evaluate((m) => (window as unknown as { __mockTerminal: { emit: (x: unknown) => void } }).__mockTerminal.emit(m), msg);
  const groupOf = (id: number) => panel.evaluate(async (i) => (await chrome.tabs.get(i)).groupId, id);
  const groupInfo = (g: number) => panel.evaluate((id) => chrome.tabGroups.get(id), g);

  // Open Terminal tab and start a fake terminal session in background mode.
  await panel.getByTestId('tab-terminal').click();
  await expect(panel.getByTestId('terminal-tab')).toBeVisible({ timeout: 10_000 });
  await emit({
    kind: 'helper',
    message: {
      type: 'hello',
      version: '0.1.3',
      os: 'darwin',
      agents: [{ id: 'claude', name: 'Claude Code', version: '1.0.0', tier: 'full' }],
    },
  });
  await emit({
    kind: 'helper',
    message: {
      type: 'workspaces',
      workspaces: [{ workspace_id: 'w1', mode: 'assistant', name: '이사 준비', last_used: '' }],
      done: true,
    },
  });
  await emit({ kind: 'helper', message: { type: 'started', session_id: 's-bg', workspace_id: 'w1', agent: 'claude', session_secret: SECRET } });

  // Target tab is grouped with static working label "🤖 Pilot ●".
  await expect.poll(() => groupOf(targetTabId)).toBeGreaterThan(0);
  const gid = await groupOf(targetTabId);
  await expect.poll(() => groupInfo(gid)).toMatchObject({ title: '🤖 Pilot ●', color: 'purple' });

  // Transition to idle updates static group label to "🤖 Pilot ✓" (green), then back to working "🤖 Pilot ●".
  await emit({ kind: 'helper', message: { type: 'activity', session_id: 's-bg', state: 'idle' } });
  await expect.poll(() => groupInfo(gid)).toMatchObject({ title: '🤖 Pilot ✓', color: 'green' });
  await emit({ kind: 'helper', message: { type: 'activity', session_id: 's-bg', state: 'busy' } });
  await expect.poll(() => groupInfo(gid)).toMatchObject({ title: '🤖 Pilot ●', color: 'purple' });

  // Activate the target tab inside the Pilot group -> Chrome cannot collapse it; TerminalTab shows the deferred notice.
  await panel.evaluate((id) => chrome.tabs.update(id, { active: true }), targetTabId);
  await expect(panel.getByTestId('terminal-collapse-notice')).toContainText('다른 탭으로 이동하면 자동으로 접힙니다');
  expect((await groupInfo(gid)).collapsed).toBe(false);

  // Activate a tab outside the Pilot group (the panel page tab) -> group collapses automatically and notice disappears.
  await panel.evaluate((id) => chrome.tabs.update(id, { active: true }), panelTabId);
  await expect.poll(async () => (await groupInfo(gid)).collapsed).toBe(true);
  await expect(panel.getByTestId('terminal-collapse-notice')).toHaveCount(0);

  // Connect the terminal CLI's MCP server (its calls carry the terminal session's id) and operate inside the COLLAPSED tab group!
  const claude = await helperMcpClient('claude-code', port, token, 's-bg', SECRET);
  let openedTabId = -1;
  try {
    await expect(panel.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 30_000 });

    // 1. open_tab creates a background tab (active: false), keeps panelTabId active, and joins the MCP session's own group:
    // the tab it works in left the chat's Pilot group for its lane's group, which collapses the same way. The terminal
    // CLI's lane keeps the terminal's labels (🤖 Pilot ●/!/✓), as the Pilot group showed before lanes.
    const openRes = textOf(await claude.callTool({ name: 'open_tab', arguments: { url: `${site.url}/page2.html` } }));
    expect(openRes).toContain('Opened T2');
    await expect(panel.getByTestId('terminal-agent-tabs-status')).toContainText('에이전트 탭 1 / 6');

    const activeNow = await panel.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id);
    expect(activeNow).toBe(panelTabId);

    openedTabId = await panel.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)!.id!, `${site.url}/page2.html`);
    await expect.poll(() => groupOf(openedTabId)).toBeGreaterThan(0);
    const laneGid = await groupOf(openedTabId);
    expect(laneGid).not.toBe(gid);
    expect(await groupOf(targetTabId)).toBe(laneGid);
    await expect.poll(() => groupInfo(laneGid)).toMatchObject({ title: '🤖 Pilot ●', color: 'purple' });
    await expect.poll(async () => (await groupInfo(laneGid)).collapsed).toBe(true);

    // 2. Debugger operation (real click + snapshot) & screenshot inside the COLLAPSED tab group ([확인 필요] check).
    const shotRes = await claude.callTool({ name: 'screenshot', arguments: {} });
    const imgPart = (shotRes.content as Array<{ type: string; data?: string }>).find((c) => c.type === 'image');
    expect(imgPart?.data && imgPart.data.length > 100).toBe(true);

    // 2b. A sibling session that names "s-bg" but holds another secret (a prompt-injected CLI) gets nothing of it:
    // its claim is refused and logged, the call still runs as an outside one.
    const refusedRecords = panel.locator('[data-testid=bridge-record][data-status=declined]').filter({ hasText: 'Terminal session id refused' });
    const spoof = await helperMcpClient('spoofer', port, token, 's-bg', SIBLING_SECRET);
    try {
      await spoof.callTool({ name: 'list_tabs', arguments: {} });
      await panel.getByTestId('bridge-indicator').click();
      await expect(refusedRecords).toHaveCount(1);
      await panel.getByTestId('tab-terminal').click();
    } finally {
      await spoof.close();
    }

    // Switch back to T1 (without fronting it) and click a non-risky button via debugger while collapsed.
    const swRes = textOf(await claude.callTool({ name: 'switch_tab', arguments: { tab: 'T1' } }));
    expect(swRes).toContain('Now working in T1');
    const activeAfterSwitch = await panel.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id);
    expect(activeAfterSwitch).toBe(panelTabId);

    const farBtnRef = Number(/\[(\d+)\] button "Far away button"/.exec(swRes)?.[1]);
    expect(farBtnRef).toBeGreaterThan(0);
    const clickOut = textOf(await claude.callTool({ name: 'click', arguments: { ref: farBtnRef } }));
    expect(clickOut).toContain('Clicked');
    expect(await target.locator('#result').textContent()).toBe('Far button clicked');
    expect((await groupInfo(laneGid)).collapsed).toBe(true);

    // Trigger a risky click to verify the waiting label "🤖 Pilot !" + color change on the CLI's group.
    const payRef = Number(/\[(\d+)\] button "Pay now"/.exec(swRes)?.[1]);
    expect(payRef).toBeGreaterThan(0);

    const pendingClick = claude.callTool({ name: 'click', arguments: { ref: payRef } });
    await expect(panel.getByTestId('terminal-drawer')).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => groupInfo(laneGid)).toMatchObject({ title: '🤖 Pilot !', color: 'yellow' });

    await panel.getByTestId('bridge-confirm-deny').click();
    await pendingClick;
    await expect.poll(() => groupInfo(laneGid)).toMatchObject({ title: '🤖 Pilot ●', color: 'purple' });

    // 3. Top bar "에이전트 탭 정리" closes the agent-opened tab and keeps the user's tab open.
    await panel.getByTestId('terminal-cleanup-tabs').click();
    await expect(panel.getByTestId('terminal-agent-tabs-status')).toContainText('에이전트 탭 0 / 6');
    const existsAfterCleanup = await panel.evaluate(
      async ([userId, agentId]) => ({
        user: await chrome.tabs.get(userId).then(() => true, () => false),
        agent: await chrome.tabs.get(agentId).then(() => true, () => false),
      }),
      [targetTabId, openedTabId],
    );
    expect(existsAfterCleanup).toEqual({ user: true, agent: false });

    // 4. Last-tab exception: open a new agent tab, close user tab so only the agent tab remains in scope, then clean up.
    await claude.callTool({ name: 'open_tab', arguments: { url: `${site.url}/page2.html` } });
    const soleAgentTabId = await panel.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)!.id!, `${site.url}/page2.html`);
    await expect(panel.getByTestId('terminal-agent-tabs-status')).toContainText('에이전트 탭 1 / 6');

    await panel.evaluate((id) => chrome.tabs.remove(id), targetTabId);
    await panel.getByTestId('terminal-cleanup-tabs').click();

    await expect(panel.getByTestId('terminal-agent-tabs-status')).toContainText('에이전트 탭 0 / 6');
    // The sole remaining tab was NOT closed; it was ungrouped instead.
    const soleAfter = await panel.evaluate(async (id) => {
      const t = await chrome.tabs.get(id).catch(() => null);
      return t ? { open: true, groupId: t.groupId } : { open: false, groupId: -1 };
    }, soleAgentTabId);
    expect(soleAfter).toEqual({ open: true, groupId: -1 });
  } finally {
    await claude.close();
  }
});
