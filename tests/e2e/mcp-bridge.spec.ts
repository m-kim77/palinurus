import { randomBytes } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { expect, openSettings, test } from './fixtures';
import { freePort, logOf, mcpClient, pidOf, textOf, type Content } from './mcp-client';
import { startSite } from './servers';

// The MCP path end to end: real bridge processes on stdio (as Claude Code and Codex start them),
// the real extension's side panel on the other side of the WebSocket.

let site: Awaited<ReturnType<typeof startSite>>;
test.beforeAll(async () => {
  site = await startSite();
});
test.afterAll(() => site.close());

test('Claude Code and Codex share one bridge port and drive the panel under its settings', async ({ openPanel }) => {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const { page, target } = await openPanel(site.url + '/', { bridge: { enabled: true, port, token } });
  const claude = await mcpClient('claude-code', port, token);
  const codex = await mcpClient('codex-mcp-client', port, token);
  try {
    await expect(page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
    await expect.poll(async () => (await codex.listTools()).tools.map((t) => t.name), { timeout: 10_000 }).toContain('screenshot');
    const names = (await claude.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['get_page', 'click', 'type', 'navigate', 'list_tabs', 'screenshot']));
    // With no folder connected the file tools are still offered, for the client's own screenshot captures.
    expect(names).toEqual(expect.arrayContaining(['list_files', 'read_file', 'upload_file']));
    // The clients do tables and web search themselves.
    expect(names).not.toContain('present_table');
    expect(names).not.toContain('web_search');

    // Each client gets a page (the second bridge relays through the first one's port). Each session
    // works in its own tabs: Claude Code in the one the user picked, Codex in a new one (workspaces §3.1).
    const snap = textOf(await claude.callTool({ name: 'get_page', arguments: {} }));
    const pay = Number(/\[(\d+)\] button "Pay now"/.exec(snap)?.[1]);
    expect(pay).toBeGreaterThan(0);
    // list_tabs before any assignment is read-only: it lists nothing and takes no tab.
    expect(textOf(await codex.callTool({ name: 'list_tabs', arguments: {} }))).toContain('아직 배정된 탭이 없습니다');
    const first = textOf(await codex.callTool({ name: 'get_page', arguments: {} }));
    expect(first).toContain('No tab was picked or viewed, so this session started in a new tab');
    expect(textOf(await codex.callTool({ name: 'list_tabs', arguments: {} }))).toContain('T1');
    await codex.callTool({ name: 'navigate', arguments: { url: site.url + '/' } });
    const shot = (await codex.callTool({ name: 'screenshot', arguments: {} })).content as Content;
    expect(shot[1]).toMatchObject({ type: 'image', mimeType: 'image/jpeg' });
    expect(shot[1].data!.length).toBeGreaterThan(1000);

    // A pay button waits for the user in the panel, whichever tab of the panel is open; deny wins.
    const denied = claude.callTool({ name: 'click', arguments: { ref: pay } });
    await expect(page.getByTestId('bridge-confirm-bar')).toContainText('Claude Code가 누르려고 합니다: Pay now');
    // The toolbar icon is marked while the user is waited for, and cleared after.
    const badge = () => page.evaluate(() => chrome.action.getBadgeText({}));
    await expect.poll(badge).toBe('!');
    await page.getByTestId('bridge-confirm-deny').click();
    const no = await denied;
    expect(no.isError).toBe(true);
    expect(textOf(no)).toContain('Do not retry it');
    await expect.poll(badge).toBe('');
    await expect(target.locator('#result')).toHaveText('');

    const codexPay = Number(/\[(\d+)\] button "Pay now"/.exec(textOf(await codex.callTool({ name: 'get_page', arguments: {} })))?.[1]);
    const allowed = codex.callTool({ name: 'click', arguments: { ref: codexPay } });
    await expect(page.getByTestId('bridge-confirm-bar')).toContainText('Codex가 누르려고 합니다: Pay now');
    await page.getByTestId('bridge-confirm-allow').click();
    expect((await allowed).isError).toBeUndefined();
    // Paid in Codex's own tab, not in the tab Claude Code works in.
    expect(textOf(await codex.callTool({ name: 'get_page_text', arguments: {} }))).toContain('Paid');
    await expect(target.locator('#result')).toHaveText('');
    await expect(page.getByTestId('bridge-confirm-bar')).toHaveCount(0);

    // The site limit applies to the clients too: another site is refused before any request.
    const sitePort = new URL(site.url).port;
    await page.evaluate(async (allow) => {
      const { settings } = await chrome.storage.local.get('settings');
      await chrome.storage.local.set({ settings: { ...settings, siteLimit: { enabled: true, allow } } });
    }, `127.0.0.1:${sitePort}`);
    site.log.length = 0;
    await expect
      .poll(async () => textOf(await claude.callTool({ name: 'navigate', arguments: { url: `http://blocked.test:${sitePort}/page2.html` } })))
      .toContain('Not opened');
    expect(site.log.filter((r) => String(r.headers.host).startsWith('blocked.test'))).toHaveLength(0);

    // The panel keeps a record of what each client did.
    await page.getByTestId('bridge-indicator').click();
    const records = page.getByTestId('bridge-record');
    await expect(records.filter({ hasText: 'Claude Code' }).first()).toBeVisible();
    await expect(records.filter({ hasText: 'Codex' }).first()).toBeVisible();
    await expect(page.locator('[data-testid=bridge-record][data-status=declined]')).toHaveCount(1);
    await expect(records.filter({ hasText: '스크린샷' })).toHaveCount(1);
  } finally {
    await codex.close();
    await claude.close();
  }
  // Both clients gone: the panel waits for the next one.
  await openSettings(page, 'mcp');
  await expect(page.getByTestId('bridge-status')).toContainText('브릿지를 기다리는 중', { timeout: 15_000 });
});

test('each MCP session works in a tab group of its own, named and coloured as its lane; one that waits for the user turns red', async ({ openPanel }) => {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const { page, tabId } = await openPanel(site.url + '/', { bridge: { enabled: true, port, token } });
  const claude = await mcpClient('claude-code', port, token);
  const codex = await mcpClient('codex-mcp-client', port, token);
  try {
    await expect(page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
    // Claude Code works in the tab the user picked, Codex in a new one.
    const snap = textOf(await claude.callTool({ name: 'get_page', arguments: {} }));
    const pay = Number(/\[(\d+)\] button "Pay now"/.exec(snap)?.[1]);
    expect(pay).toBeGreaterThan(0);
    await codex.callTool({ name: 'navigate', arguments: { url: `${site.url}/page2.html` } });
    const codexTab: number = await page.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)!.id!, `${site.url}/page2.html`);

    // What the tab strip shows, as the extension reads it from Chrome: every group, and the group of a tab.
    const strip = () =>
      page.evaluate(async () => (await chrome.tabGroups.query({})).map((g) => ({ title: g.title ?? '', color: g.color })).sort((a, b) => a.title.localeCompare(b.title)));
    const groupOf = (id: number) =>
      page.evaluate(async (i) => {
        const g = (await chrome.tabs.get(i)).groupId;
        const info = g > 0 ? await chrome.tabGroups.get(g) : undefined;
        return { id: g, title: info?.title ?? '', color: info?.color ?? '' };
      }, id);

    // Two sessions, two groups: each with its lane's name and colour (a call's activity may follow the name).
    await expect.poll(strip).toEqual([
      { title: expect.stringMatching(/^Claude Code ①/), color: 'blue' },
      { title: expect.stringMatching(/^Codex ①/), color: 'green' },
    ]);
    const claudeGroup = await groupOf(tabId);
    const codexGroup = await groupOf(codexTab);
    expect(claudeGroup.id).toBeGreaterThan(0);
    expect(codexGroup.id).toBeGreaterThan(0);
    expect(claudeGroup.id).not.toBe(codexGroup.id);
    expect(claudeGroup.title).toMatch(/^Claude Code ①/);
    expect(codexGroup.title).toMatch(/^Codex ①/);
    // Quiet for a while: the names alone.
    await expect.poll(strip, { timeout: 20_000 }).toEqual([
      { title: 'Claude Code ①', color: 'blue' },
      { title: 'Codex ①', color: 'green' },
    ]);

    // A session that waits for the user's answer: its group is red with the warning; the other one is not.
    const waiting = claude.callTool({ name: 'click', arguments: { ref: pay } });
    await expect(page.getByTestId('bridge-confirm-bar')).toContainText('Claude Code가 누르려고 합니다: Pay now');
    await expect.poll(() => groupOf(tabId)).toEqual({ id: claudeGroup.id, title: '⚠ Claude Code ① · 승인 대기', color: 'red' });
    expect(await groupOf(codexTab)).toMatchObject({ id: codexGroup.id, title: 'Codex ①', color: 'green' });
    await page.getByTestId('bridge-confirm-deny').click();
    expect((await waiting).isError).toBe(true);
    // Answered: back to the lane's colour, and still one group per session.
    await expect.poll(async () => (await groupOf(tabId)).color).toBe('blue');
    expect((await groupOf(tabId)).title).toMatch(/^Claude Code ①/);
    expect((await groupOf(tabId)).title).not.toContain('⚠');
    expect((await strip()).length).toBe(2);
  } finally {
    await codex.close();
    await claude.close();
  }
  // Both sessions ended: their groups stay, with a ✓, until the user ungroups them.
  await expect
    .poll(async () => page.evaluate(async () => (await chrome.tabGroups.query({})).map((g) => g.title ?? '').sort()), { timeout: 20_000 })
    .toEqual(['Claude Code ① ✓', 'Codex ① ✓']);
  await page.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    const grouped = tabs.filter((t) => t.groupId > 0).map((t) => t.id!);
    await chrome.tabs.ungroup(grouped as [number, ...number[]]);
  });
  await expect.poll(() => page.evaluate(async () => (await chrome.tabGroups.query({})).length)).toBe(0);
  // Ungrouped for good: nothing groups them again.
  await page.waitForTimeout(1500);
  expect(await page.evaluate(async () => (await chrome.tabGroups.query({})).length)).toBe(0);
});

test('closing the panel ungroups an ended session’s ✓ group and leaves its tab', async ({ context, extensionId, openPanel }) => {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const { page, tabId } = await openPanel(site.url + '/', { bridge: { enabled: true, port, token } });
  const claude = await mcpClient('claude-code', port, token);
  const groupOf = (p: typeof page, id: number) => p.evaluate(async (i) => (await chrome.tabs.get(i)).groupId, id);
  try {
    await expect(page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
    await claude.callTool({ name: 'get_page', arguments: {} });
    await expect.poll(() => groupOf(page, tabId)).toBeGreaterThan(0);
  } finally {
    await claude.close();
  }
  await expect
    .poll(() => page.evaluate(async (i) => (await chrome.tabGroups.get((await chrome.tabs.get(i)).groupId).catch(() => undefined))?.title, tabId), { timeout: 20_000 })
    .toBe('Claude Code ① ✓');
  // A second extension page to look from once the panel is gone.
  const helper = await context.newPage();
  await helper.goto(`chrome-extension://${extensionId}/sidepanel.html?helper=1&tabId=999999`);
  await page.close();
  await expect.poll(() => groupOf(helper, tabId), { timeout: 5000 }).toBe(-1);
  expect(await helper.evaluate((i) => chrome.tabs.get(i).then(() => true, () => false), tabId)).toBe(true);
});

test('the panel runs nothing for a program on the port that cannot prove the token', async ({ openPanel }) => {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  // Plays the bridge without knowing the token, and asks for a click anyway.
  const wss = new WebSocketServer({ port, host: '127.0.0.1' });
  const got: string[] = [];
  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'hello', v: 1, nonce: randomBytes(16).toString('hex') }));
    ws.on('message', (d) => {
      got.push(String(d));
      ws.send(JSON.stringify({ type: 'ready', proof: randomBytes(32).toString('hex') }));
      ws.send(JSON.stringify({ type: 'call', id: '1', name: 'click', args: { ref: 1 } }));
    });
  });
  try {
    const { page, target } = await openPanel(site.url + '/', { bridge: { enabled: true, port, token } });
    await openSettings(page, 'mcp');
    await expect(page.getByTestId('bridge-status')).toContainText('토큰을 증명하지 못해', { timeout: 15_000 });
    expect(got.length).toBeGreaterThan(0);
    expect(got.every((m) => JSON.parse(m).type === 'auth' && !m.includes(token))).toBe(true);
    await expect(target.locator('#result')).toHaveText('');
    await page.getByTestId('bridge-indicator').click();
    await expect(page.getByTestId('bridge-record')).toHaveCount(0);
  } finally {
    await new Promise((r) => wss.close(r));
  }

  // A real bridge with another token: the panel says the tokens differ.
  const other = await freePort();
  const stranger = await mcpClient('claude-code', other, randomBytes(32).toString('hex'));
  try {
    const { page } = await openPanel(site.url + '/', { bridge: { enabled: true, port: other, token } });
    await openSettings(page, 'mcp');
    await expect(page.getByTestId('bridge-status')).toContainText('브릿지의 토큰이 다릅니다', { timeout: 15_000 });
  } finally {
    await stranger.close();
  }
});

test('settings: the connection is off by default; turning it on makes a token and shows both client configs', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/');
  await expect(page.getByTestId('bridge-indicator')).toHaveCount(0);
  await openSettings(page, 'mcp');
  await expect(page.getByTestId('bridge-enabled')).not.toBeChecked();
  await page.getByTestId('bridge-enabled').check();
  await expect(page.getByTestId('bridge-indicator')).toBeVisible();
  const token = await page.getByTestId('bridge-token').inputValue();
  expect(token).toMatch(/^[0-9a-f]{64}$/);
  // The token stays out of the snippets until Show; Copy takes the real one either way.
  await expect(page.getByTestId('bridge-claude-add')).toContainText('claude mcp add palinurus --scope user -e PALINURUS_TOKEN=•');
  await expect(page.getByTestId('bridge-claude-add')).not.toContainText(token);
  await expect(page.getByTestId('bridge-codex-toml')).not.toContainText(token);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.getByTestId('bridge-claude-add-copy').click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`claude mcp add palinurus --scope user -e PALINURUS_TOKEN=${token} -e PALINURUS_PORT=18741 -- node /path/to/palinurus/mcp-bridge/src/index.ts`);
  await page.getByTestId('bridge-token-show').click();
  await expect(page.getByTestId('bridge-claude-add')).toContainText(`PALINURUS_TOKEN=${token}`);
  await expect(page.getByTestId('bridge-codex-toml')).toContainText(`PALINURUS_TOKEN = "${token}"`);
  await expect(page.getByTestId('bridge-codex-toml')).toContainText('[mcp_servers.palinurus]');
  await page.getByTestId('bridge-mcp-json-fold').locator('summary').click();
  await expect(page.getByTestId('bridge-mcp-json')).toContainText('"PALINURUS_TOKEN": "${PALINURUS_TOKEN}"');
  await expect(page.getByTestId('bridge-mcp-json')).toContainText('"PALINURUS_PORT": "18741"');
  await page.getByTestId('bridge-token-new').click();
  await expect(page.getByTestId('bridge-token')).toHaveValue(token);
  await page.getByTestId('bridge-token-new').click();
  await expect(page.getByTestId('bridge-token')).not.toHaveValue(token);
  // Off again: the token stays for next time.
  await page.getByTestId('bridge-enabled').uncheck();
  await expect(page.getByTestId('bridge-indicator')).toHaveCount(0);
  const saved = await page.evaluate(async () => (await chrome.storage.local.get('settings')).settings.bridge);
  expect(saved.enabled).toBe(false);
  expect(saved.token).toMatch(/^[0-9a-f]{64}$/);
});

test('an MCP client is offered fill_identity once an identity profile is stored, and keeps it when the vault locks (the user is asked for the password then)', async ({ openPanel }) => {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const { page } = await openPanel(site.url + '/', { bridge: { enabled: true, port, token } });
  const claude = await mcpClient('claude-code', port, token);
  const names = async () => (await claude.listTools()).tools.map((t) => t.name);
  try {
    await expect(page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
    await expect.poll(names, { timeout: 10_000 }).toContain('screenshot');
    expect(await names()).not.toContain('fill_identity');

    await openSettings(page, 'vault');
    await page.getByTestId('vault-passphrase').fill('correct horse battery');
    await page.getByTestId('vault-unlock-btn').click();
    await page.getByTestId('identity-label').fill('내 정보');
    await page.getByTestId('identity-name').fill('홍길동');
    await page.getByTestId('identity-birth').fill('19900101');
    await page.getByTestId('identity-phone').fill('01012345678');
    await page.getByTestId('identity-add-btn').click();
    await expect(page.getByTestId('identity-profile')).toBeVisible();

    await expect.poll(names, { timeout: 10_000 }).toContain('fill_identity');

    await page.getByTestId('vault-lock-btn').click();
    await expect(page.getByTestId('vault-passphrase')).toBeVisible();
    expect(await names()).toContain('fill_identity');
  } finally {
    await claude.close();
  }
});

test('a tab one MCP client opened is its own: another client can neither see nor close it', async ({ openPanel }) => {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const { page } = await openPanel(site.url + '/', { bridge: { enabled: true, port, token } });
  const claude = await mcpClient('claude-code', port, token);
  const codex = await mcpClient('codex-mcp-client', port, token);
  try {
    await expect(page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
    expect(textOf(await claude.callTool({ name: 'open_tab', arguments: { url: `${site.url}/page2.html` } }))).toContain('Opened T2');
    const refused = await codex.callTool({ name: 'close_tab', arguments: { tab: 'T2' } });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain('is not one of your tabs');
    expect(textOf(await codex.callTool({ name: 'list_tabs', arguments: {} }))).not.toContain('page2');
    expect(textOf(await claude.callTool({ name: 'close_tab', arguments: { tab: 'T2' } }))).toContain('Closed T2');
  } finally {
    await codex.close();
    await claude.close();
  }
});

// How long the hub takes to notice a bridge that stopped answering: two of its 15 s pings, and a margin.
const HUB_NOTICES_MS = 34_000;

test('two MCP sessions keep to their own tabs, and only the process that proves its key gets its tab back after a drop', async ({ openPanel }) => {
  test.setTimeout(150_000);
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const { page, target } = await openPanel(site.url + '/', { bridge: { enabled: true, port, token } });
  const claude = await mcpClient('claude-code', port, token);
  await expect(page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
  // The second bridge finds the port taken and relays through the first.
  const codex = await mcpClient('codex-mcp-client', port, token);
  let later: Awaited<ReturnType<typeof mcpClient>> | undefined;
  let paused = false;
  try {
    // Claude Code starts in the tab the user picked (the chat lets go of it); Codex, with nothing else picked or viewed, in a new tab.
    await claude.callTool({ name: 'get_page', arguments: {} });
    const claudeTabs = textOf(await claude.callTool({ name: 'list_tabs', arguments: {} }));
    expect(claudeTabs).toContain(`T1 "Test Shop Login"`);
    const codexFirst = textOf(await codex.callTool({ name: 'navigate', arguments: { url: `${site.url}/page2.html` } }));
    expect(codexFirst).toContain('No tab was picked or viewed, so this session started in a new tab');
    const codexTabs = textOf(await codex.callTool({ name: 'list_tabs', arguments: {} }));
    expect(codexTabs).toMatch(/T1 "[^"]*" — \S*\/page2\.html/);
    expect(codexTabs).not.toContain(`${site.url}/ `);
    // Neither sees nor reaches the other's tab: each has a T1 of its own, and no T2.
    expect(textOf(await claude.callTool({ name: 'list_tabs', arguments: {} }))).not.toContain('page2');
    expect((await codex.callTool({ name: 'switch_tab', arguments: { tab: 'T2' } })).isError).toBe(true);
    expect((await claude.callTool({ name: 'close_tab', arguments: { tab: 'T2' } })).isError).toBe(true);
    await expect(target).toHaveURL(`${site.url}/`);

    // Codex's bridge joined once, as a relay.
    const joins = () => logOf(codex).match(/joined the bridge on port \d+ \(relay\)/g)?.length ?? 0;
    expect(joins()).toBe(1);
    expect(logOf(codex)).not.toContain('the hub went away');

    // Codex's bridge freezes: the hub stops hearing it and tells the panel the connection dropped.
    process.kill(pidOf(codex), 'SIGSTOP');
    paused = true;
    await page.waitForTimeout(HUB_NOTICES_MS);

    // A new Codex process (same client name, its own key) gets a lane of its own, not the old tab.
    later = await mcpClient('codex-mcp-client', port, token);
    const fresh = textOf(await later.callTool({ name: 'get_page', arguments: {} }));
    expect(fresh).toContain('started in a new tab');
    expect(fresh).not.toContain('page2');
    expect(fresh).not.toContain('Test Shop Login');
    expect(textOf(await later.callTool({ name: 'list_tabs', arguments: {} }))).not.toContain('page2');

    // The old process wakes up, reconnects on a new session, proves its key and gets its tab back.
    process.kill(pidOf(codex), 'SIGCONT');
    paused = false;
    // The hub had closed the frozen bridge's connection: once awake it finds it gone and joins again,
    // on a new connection, which the hub gives a new session id.
    await expect.poll(() => logOf(codex), { timeout: 15_000 }).toContain('the hub went away');
    await expect.poll(joins, { timeout: 15_000 }).toBe(2);
    await expect
      .poll(async () => textOf(await codex.callTool({ name: 'list_tabs', arguments: {} })), { timeout: 20_000 })
      .toMatch(/T1 "[^"]*" — \S*\/page2\.html/);
    const back = textOf(await codex.callTool({ name: 'list_tabs', arguments: {} }));
    expect(back).not.toContain('started in a new tab');
    // And the new process still has only its own tab.
    expect(textOf(await later.callTool({ name: 'list_tabs', arguments: {} }))).not.toContain('page2');
  } finally {
    if (paused) process.kill(pidOf(codex), 'SIGCONT');
    await later?.close();
    await codex.close();
    await claude.close();
  }
});

test('with the vault locked, an MCP client may use the saved logins it is offered: the user is asked to open the vault', async ({ openPanel }) => {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const { page } = await openPanel(site.url + '/', { bridge: { enabled: true, port, token } });
  const claude = await mcpClient('claude-code', port, token);
  const names = async () => (await claude.listTools()).tools.map((t) => t.name);
  try {
    await expect(page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
    await openSettings(page, 'vault');
    await page.getByTestId('vault-passphrase').fill('correct horse battery');
    await page.getByTestId('vault-unlock-btn').click();
    await page.getByTestId('login-name').fill('Example shop');
    await page.getByTestId('login-id').fill('made-up-id');
    await page.getByTestId('login-password').fill('made-up-pw-123');
    await page.getByTestId('login-origins').fill('https://shop.example');
    await page.getByTestId('login-save-btn').click();
    await expect(page.getByTestId('login-entry')).toBeVisible();
    await page.getByTestId('vault-lock-btn').click();
    await expect(page.getByTestId('vault-passphrase')).toBeVisible();
    await expect.poll(names, { timeout: 10_000 }).toContain('fill_saved');

    const snap = textOf(await claude.callTool({ name: 'get_page', arguments: {} }));
    const email = Number(/\[(\d+)\] textbox(\([a-z-]+\))? "Email/.exec(snap)?.[1]);
    expect(email).toBeGreaterThan(0);
    for (const call of [
      { name: 'fill_saved', arguments: { ref: email } },
      { name: 'fill_form', arguments: { fields: [{ ref: email, saved: 'shop_id' }] } },
    ]) {
      const pending = claude.callTool(call);
      await expect(page.getByTestId('bridge-vault-unlock-bar')).toBeVisible();
      await page.getByTestId('bridge-vault-unlock-cancel').click();
      const out = textOf(await pending);
      expect(out).toMatch(/vault is locked and the user did not open it/);
      expect(out).not.toMatch(/not available/);
    }
  } finally {
    await claude.close();
  }
});

test('a screenshot is refused while a frame of a site the extension may not reach is shown, and taken when it is not', async ({ context, extensionId, openPanel }) => {
  // The user lets Palinurus reach 127.0.0.1 only (chrome://extensions → Site access → On specific sites):
  // Chrome then leaves frames.test frames out of the hiding script without an error.
  const settings = await context.newPage();
  await settings.goto('chrome://extensions');
  await settings.evaluate(async (id) => {
    const dp = (chrome as unknown as { developerPrivate: { updateExtensionConfiguration(c: object): Promise<void>; addHostPermission(id: string, host: string): Promise<void> } }).developerPrivate;
    await dp.updateExtensionConfiguration({ extensionId: id, hostAccess: 'ON_SPECIFIC_SITES' });
    await dp.addHostPermission(id, 'http://127.0.0.1/*');
  }, extensionId);
  await settings.close();
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const { page, target } = await openPanel(site.url + '/shot-frames.html?hide=1', { bridge: { enabled: true, port, token } });
  const claude = await mcpClient('claude-code', port, token);
  const shoot = () => claude.callTool({ name: 'screenshot', arguments: {} });
  try {
    await expect(page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
    // The other site's frame is hidden; the page's own frame and Chrome's error page for the refused one do not stop it.
    await expect(target.frameLocator('#own').locator('p')).toHaveText('Own frame');
    const hidden = await shoot();
    expect(hidden.isError).toBeUndefined();
    expect((hidden.content as Content).some((c) => c.type === 'image')).toBe(true);

    await target.goto(site.url + '/shot-frames.html');
    await expect(target.frameLocator('#other').locator('button')).toBeVisible();
    const refused = await shoot();
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatch(/스크린샷을 찍지 않았습니다.*프레임\(http:\/\/frames\.test:\d+\)/);
    expect((refused.content as Content).some((c) => c.type === 'image')).toBe(false);

    // A frame too small to show a field does not stop it.
    await target.goto(site.url + '/shot-frames.html?tiny=1');
    await expect(target.locator('#other')).toBeAttached();
    expect((await shoot()).isError).toBeUndefined();
  } finally {
    await claude.close();
  }
});

test('a screenshot saved with save_as is listed, read and uploaded as @captures/<name>, and only for the client that took it', async ({ openPanel }) => {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const { page, target } = await openPanel(site.url + '/', { bridge: { enabled: true, port, token } });
  const claude = await mcpClient('claude-code', port, token);
  const codex = await mcpClient('codex-mcp-client', port, token);
  try {
    await expect(page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
    const shoot = (saveAs: string) => claude.callTool({ name: 'screenshot', arguments: { save_as: saveAs } });

    const saved = await shoot('proof.jpg');
    expect(saved.isError).toBeUndefined();
    expect(textOf(saved)).toContain('Saved to @captures/proof.jpg');
    expect((saved.content as Content).some((c) => c.type === 'image')).toBe(true);

    // A name already taken is not overwritten, and a path is not a name.
    const again = await shoot('Proof.JPG');
    expect(again.isError).toBe(true);
    const path = await shoot('../proof.jpg');
    expect(path.isError).toBe(true);
    expect(textOf(path)).toContain('plain filename');

    expect(textOf(await claude.callTool({ name: 'list_files', arguments: {} }))).toMatch(/^@captures\/proof\.jpg \(/m);
    const read = await claude.callTool({ name: 'read_file', arguments: { path: '@captures/proof.jpg' } });
    expect(read.isError).toBeUndefined();
    expect((read.content as Content).find((c) => c.type === 'image')).toMatchObject({ mimeType: 'image/jpeg' });

    // Captures belong to the client that took them.
    expect(textOf(await codex.callTool({ name: 'list_files', arguments: {} }))).not.toContain('proof.jpg');
    const other = await codex.callTool({ name: 'read_file', arguments: { path: '@captures/proof.jpg' } });
    expect(other.isError).toBe(true);

    // The upload is asked about like one from a folder, then the capture is in the page's file input.
    const snap = textOf(await claude.callTool({ name: 'get_page', arguments: {} }));
    const input = Number(/\[(\d+)\] file-input/.exec(snap)?.[1]);
    expect(input).toBeGreaterThan(0);
    const upload = claude.callTool({ name: 'upload_file', arguments: { ref: input, path: '@captures/proof.jpg' } });
    const host = new URL(site.url).host;
    await expect(page.getByTestId('bridge-confirm-bar')).toContainText(`Claude Code가 내 파일을 이 사이트에 올리려고 합니다: @captures/proof.jpg → ${host}`);
    await page.getByTestId('bridge-confirm-allow').click();
    expect((await upload).isError).toBeUndefined();
    await expect(target.locator('#upname')).toHaveText(/^proof\.jpg:\d+$/);
  } finally {
    await claude.close();
    await codex.close();
  }
});

test('resetting prompts needs confirmation', async ({ openPanel }) => {
  const { page } = await openPanel(site.url + '/', { quickPrompts: ['keep me'] });
  await openSettings(page, 'quick');
  const reset = page.getByRole('button', { name: '기본값으로', exact: true });
  await reset.click();
  await expect(page.getByRole('button', { name: '한 번 더 눌러 초기화' })).toBeVisible();
  await expect(page.getByTestId('quick-prompts')).toHaveValue('keep me');
  await page.getByTestId('quick-prompts-reset').click();
  await expect(page.getByTestId('quick-prompts')).not.toHaveValue('keep me');
});
