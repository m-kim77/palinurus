import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Page } from '@playwright/test';
import { expect, mockSettings, openSettings, test } from './fixtures';
import { freePort, mcpClient, textOf } from './mcp-client';
import { startMockLLM, startSite } from './servers';

// MCP sessions and their lanes' tabs in real Chrome (workspaces §3.1, §4): which tab a session
// starts in, the user's later picks, the chat letting go of a tab a session took, and a tab the
// user takes away mid-call.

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

const tabIdOf = (panel: Page, url: string) => panel.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)!.id!, url);
const groupOf = (panel: Page, id: number) => panel.evaluate(async (i) => (await chrome.tabs.get(i)).groupId, id);
const tabCount = (panel: Page) => panel.evaluate(async () => (await chrome.tabs.query({})).length);

async function bridge(openPanel: (url: string, settings?: object) => Promise<{ page: Page; target: Page; tabId: number }>, more: object = {}) {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const panel = await openPanel(site.url + '/', { ...more, bridge: { enabled: true, port, token } });
  const claude = await mcpClient('claude-code', port, token);
  await expect(panel.page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
  return { ...panel, port, token, claude };
}

test('the only session follows the user’s new pick, and a tab it takes leaves the chat’s tabs', async ({ context, openPanel }) => {
  const { page, claude } = await bridge(openPanel);
  try {
    // The session starts in the tab the user picked; the chat lets go of it (§3.1 handover).
    await expect(page.getByTestId('scope-tab')).toHaveCount(1);
    expect(textOf(await claude.callTool({ name: 'get_page', arguments: {} }))).toContain('Pay now');
    await expect(page.getByTestId('scope-tab')).toHaveCount(0);

    // The user picks another tab in the panel: the next call works there, as before lanes.
    const other = await context.newPage();
    await other.goto(`${site.url}/page2.html`);
    const otherId = await tabIdOf(page, other.url());
    await page.getByTestId('target-select').selectOption(String(otherId));
    await claude.callTool({ name: 'get_page', arguments: {} });
    const next = textOf(await claude.callTool({ name: 'list_tabs', arguments: {} }));
    expect(next).toMatch(/T2 "Search" — \S*\/page2\.html \(current\)/);
    expect(next).toContain('T1 "Test Shop Login"');
    await expect(page.getByTestId('scope-tab')).toHaveCount(0);
  } finally {
    await claude.close();
  }
});

test('a tab a session has is shown as that session’s in the chat’s picker and cannot be picked', async ({ context, openPanel }) => {
  const { page, claude } = await bridge(openPanel);
  try {
    await claude.callTool({ name: 'get_page', arguments: {} });
    const other = await context.newPage();
    await other.goto(`${site.url}/page2.html`);
    const otherId = await tabIdOf(page, other.url());
    await page.getByTestId('target-select').selectOption(String(otherId));
    await claude.callTool({ name: 'get_page', arguments: {} });
    expect(textOf(await claude.callTool({ name: 'list_tabs', arguments: {} }))).toMatch(/T2 "Search" .*\(current\)/);
    // The session has T2 now: the chat's picker names it and does not offer it (no pick for the session to follow).
    const option = page.getByTestId('target-select').locator(`option[value="${otherId}"]`);
    await expect(option).toBeDisabled();
    await expect(option).toContainText('Claude Code ① 사용 중');
    await claude.callTool({ name: 'switch_tab', arguments: { tab: 'T1' } });
    expect(textOf(await claude.callTool({ name: 'list_tabs', arguments: {} }))).toMatch(/T1 "Test Shop Login" .*\(current\)/);
  } finally {
    await claude.close();
  }
});

test('a tab the user ungrouped and then picks again goes back into the session’s group', async ({ context, openPanel }) => {
  const { page, tabId, claude } = await bridge(openPanel);
  try {
    await claude.callTool({ name: 'get_page', arguments: {} });
    await expect.poll(() => groupOf(page, tabId)).toBeGreaterThan(0);
    const laneGroup = await groupOf(page, tabId);
    const other = await context.newPage();
    await other.goto(`${site.url}/page2.html`);
    const otherId = await tabIdOf(page, other.url());
    await page.getByTestId('target-select').selectOption(String(otherId));
    await claude.callTool({ name: 'get_page', arguments: {} });
    await expect.poll(() => groupOf(page, otherId)).toBe(laneGroup);

    // Ungrouped: the session lets go of it.
    await page.evaluate((id) => chrome.tabs.ungroup(id), otherId);
    await expect.poll(async () => textOf(await claude.callTool({ name: 'list_tabs', arguments: {} }))).not.toContain('page2.html');
    expect(await groupOf(page, otherId)).toBe(-1);

    // Picked again: the session takes it again, and it is in the session's group, not loose.
    await page.getByTestId('target-select').selectOption(String(otherId));
    await claude.callTool({ name: 'get_page', arguments: {} });
    expect(textOf(await claude.callTool({ name: 'list_tabs', arguments: {} }))).toContain('page2.html');
    await expect.poll(() => groupOf(page, otherId)).toBe(laneGroup);
  } finally {
    await claude.close();
  }
});

test('a pick the chat already used is not followed by the session: only picks made after the chat’s message are', async ({ context, openPanel }) => {
  const { page, claude } = await bridge(openPanel, mockSettings(llm.url));
  try {
    await claude.callTool({ name: 'get_page', arguments: {} });
    const other = await context.newPage();
    await other.goto(`${site.url}/page2.html`);
    const otherId = await tabIdOf(page, other.url());
    // The user picks a tab for the chat and sends a message there.
    await page.getByTestId('target-select').selectOption(String(otherId));
    await page.getByTestId('chat-input').fill('hello');
    await page.getByTestId('send').click();
    await expect(page.getByTestId('msg-assistant').last()).toHaveText('OK');

    // The session's next call keeps to its own tab; the chat keeps its tab.
    expect(textOf(await claude.callTool({ name: 'list_tabs', arguments: {} }))).not.toContain('page2.html');
    await expect(page.getByTestId('scope-tab')).toHaveCount(1);
  } finally {
    await claude.close();
  }
});

test('dragging the tab a chat works in into a session’s group stops the chat, and the tab is the session’s', async ({ context, openPanel }) => {
  const { page, tabId, claude } = await bridge(openPanel, mockSettings(llm.url));
  try {
    await claude.callTool({ name: 'get_page', arguments: {} });
    await expect.poll(() => groupOf(page, tabId)).toBeGreaterThan(0);
    const laneGroup = await groupOf(page, tabId);

    // The chat works in another tab the user picked.
    const other = await context.newPage();
    await other.goto(`${site.url}/page2.html`);
    const otherId = await tabIdOf(page, other.url());
    await page.getByTestId('target-select').selectOption(String(otherId));
    await page.getByTestId('chat-input').fill('scenario:interrupt');
    await page.getByTestId('send').click();
    await expect(page.getByTestId('stop')).toBeVisible();

    // The user drags that tab into Claude Code's group: the chat lets go of it and stops.
    await page.evaluate(([id, g]) => chrome.tabs.group({ groupId: g, tabIds: id }), [otherId, laneGroup] as const);
    await expect(page.getByText(/Claude Code ①이\(가\) T\d+ 탭을 가져가서 멈췄습니다/)).toBeVisible();
    await expect(page.getByTestId('stop')).toHaveCount(0);
    await expect(page.getByTestId('scope-tab')).toHaveCount(0);
    expect(await groupOf(page, otherId)).toBe(laneGroup);
    expect(textOf(await claude.callTool({ name: 'list_tabs', arguments: {} }))).toContain('page2.html');
  } finally {
    await claude.close();
  }
});

test('a second session starts in the tab the user views when the picked one is taken, and a file-only call takes no tab', async ({ context, openPanel }) => {
  const { page, port, token, claude } = await bridge(openPanel);
  const codex = await mcpClient('codex-mcp-client', port, token);
  try {
    await claude.callTool({ name: 'get_page', arguments: {} });

    // Reading files needs no tab: none is opened or taken.
    const before = await tabCount(page);
    const files = await codex.callTool({ name: 'list_files', arguments: {} });
    expect(textOf(files)).not.toContain('new tab');
    expect(await tabCount(page)).toBe(before);

    // The user views a tab no session has: Codex's first browser call starts there (§3.1 rule 2).
    const viewed = await context.newPage();
    await viewed.goto(`${site.url}/page2.html`);
    const viewedId = await tabIdOf(page, viewed.url());
    await page.evaluate((id) => chrome.tabs.update(id, { active: true }), viewedId);
    // list_tabs is read-only: it assigns nothing, so no tab is taken before Codex's first browser call.
    expect(textOf(await codex.callTool({ name: 'list_tabs', arguments: {} }))).toContain('아직 배정된 탭이 없습니다');
    expect(await tabCount(page)).toBe(before + 1); // only the viewed tab the test opened
    expect(textOf(await codex.callTool({ name: 'get_page', arguments: {} }))).not.toContain('new tab');
    const first = textOf(await codex.callTool({ name: 'list_tabs', arguments: {} }));
    expect(first).toMatch(/T1 "Search" — \S*\/page2\.html/);
    expect(await tabCount(page)).toBe(before + 1);
    expect(textOf(await claude.callTool({ name: 'list_tabs', arguments: {} }))).not.toContain('page2');
  } finally {
    await codex.close();
    await claude.close();
  }
});

test('ungrouping the tab a session waits for approval in stops the call, and the tab is not taken back', async ({ openPanel }) => {
  const { page, target, tabId, claude } = await bridge(openPanel);
  try {
    const snap = textOf(await claude.callTool({ name: 'get_page', arguments: {} }));
    const pay = Number(/\[(\d+)\] button "Pay now"/.exec(snap)?.[1]);
    await expect.poll(() => groupOf(page, tabId)).toBeGreaterThan(0);

    const waiting = claude.callTool({ name: 'click', arguments: { ref: pay } });
    await expect(page.getByTestId('bridge-confirm-bar')).toContainText('Pay now');
    // The user takes the tab out of the session's group while the approval waits.
    await page.evaluate((id) => chrome.tabs.ungroup(id), tabId);
    const out = await waiting;
    expect(out.isError).toBe(true);
    expect(textOf(out)).toContain('took T1 away from this session');
    await expect(page.getByTestId('bridge-confirm-bar')).toHaveCount(0);
    await expect(target.locator('#result')).toHaveText('');

    // The session's next call does not get the tab back.
    const after = textOf(await claude.callTool({ name: 'list_tabs', arguments: {} }));
    expect(after).not.toContain('Test Shop Login');
    await page.waitForTimeout(1000);
    expect(await groupOf(page, tabId)).toBe(-1);
  } finally {
    await claude.close();
  }
});

/**
 * A model connection for delegated work (delegate-task §8 e2e): OpenAI-compatible, scripted by the
 * task. "read" reads the page and answers with what it saw; "hang" never answers, and records when
 * the panel gives up on the request (the run was stopped).
 */
async function startDelegateModel() {
  const aborted: string[] = [];
  const hanging: string[] = [];
  const server = createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    if (req.method === 'OPTIONS') return res.end();
    const json = (body: unknown) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.url?.endsWith('/models')) return json({ data: [{ id: 'gemma' }] });
    if (!req.url?.endsWith('/chat/completions')) {
      res.writeHead(404);
      return res.end();
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as { messages: { role: string; content: unknown }[] };
    const text = body.messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
    const task = /dlg-(read|hang|stuck|help)/.exec(text)?.[1] ?? '';
    if (task === 'hang') {
      hanging.push(task);
      res.on('close', () => {
        if (!res.writableEnded) aborted.push(task);
      });
      return;
    }
    const toolTurns = body.messages.filter((m) => m.role === 'tool').length;
    // A run whose last call fails: its answer is not trusted, so it is asked why it stalled.
    if (task === 'help' && toolTurns === 0) {
      const action = { name: 'request_user_action', arguments: JSON.stringify({ reason: 'login', message: 'Sign in on the target tab' }) };
      return json({ choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 'help', type: 'function', function: action }] } }] });
    }
    if (task === 'stuck') {
      if (toolTurns === 0) return json({ choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'click', arguments: '{"ref":99999}' } }] } }] });
      return json({ choices: [{ message: { role: 'assistant', content: 'Could not click.' } }] });
    }
    if (toolTurns === 0) return json({ choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_page', arguments: '{}' } }] } }] });
    return json({ choices: [{ message: { role: 'assistant', content: text.includes('Pay now') ? 'Saw the Pay now button.' : 'No button.' } }] });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return { url, aborted, hanging, close: () => new Promise((r) => server.close(r)) };
}

test('a session delegates a task to a chosen model, reads the result, and its runs stop when it ends', async ({ openPanel }) => {
  const model = await startDelegateModel();
  const settings = {
    providers: [{ id: 'fake', name: 'Fake', kind: 'openai', baseUrl: model.url, model: 'gemma' }],
    activeProviderId: 'fake',
    delegateModels: ['fake'],
    stepLimit: 10,
  };
  const { page, port, token, claude } = await bridge(openPanel, settings);
  const codex = await mcpClient('codex-mcp-client', port, token);
  try {
    // The tool list has the three tools, the model by its display name only.
    const tools = (await claude.listTools()).tools;
    const start = tools.find((t) => t.name === 'delegate_task');
    expect(start?.inputSchema.properties?.model).toMatchObject({ enum: ['Fake · gemma'] });
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['get_delegate_result', 'stop_delegate']));
    expect(JSON.stringify(start)).not.toContain(model.url);

    // The run borrows the session's T1, reads it with the chat's tools, and answers.
    expect(textOf(await claude.callTool({ name: 'get_page', arguments: {} }))).toContain('Pay now');
    const help = JSON.parse(textOf(await claude.callTool({ name: 'delegate_task', arguments: { model: 'Fake · gemma', task: 'dlg-help', tab: 'T1' } })));
    await expect(page.getByTestId('delegate-help')).toContainText('Sign in on the target tab');
    await page.getByTestId('delegate-help').getByRole('button', { name: '계속' }).click();
    const continued = JSON.parse(textOf(await claude.callTool({ name: 'get_delegate_result', arguments: { run: help.run, wait_seconds: 15 } })));
    expect(continued.state).toBe('done');
    const started = JSON.parse(textOf(await claude.callTool({ name: 'delegate_task', arguments: { model: 'Fake · gemma', task: 'dlg-read Read the page', tab: 'T1' } })));
    expect(started).toMatchObject({ run: expect.any(String), state: 'running', model: 'Fake · gemma' });
    expect(started.offered_tools).toContain('get_page');
    expect(started.offered_tools).not.toContain('delegate_task');
    const done = JSON.parse(textOf(await claude.callTool({ name: 'get_delegate_result', arguments: { run: started.run, wait_seconds: 60, detail: 'full' } })));
    expect(done).toMatchObject({ run: started.run, state: 'done', reason: 'answer', answer: 'Saw the Pay now button.' });
    expect(done.steps[0]).toMatchObject({ tool: 'get_page', ok: true });
    // Another session cannot read it: the same answer as for a run that does not exist.
    const theirs = await codex.callTool({ name: 'get_delegate_result', arguments: { run: started.run, wait_seconds: 0 } });
    expect(theirs.isError).toBe(true);
    expect(textOf(theirs)).toContain('unknown_run');
    // The lent tab is the session's again.
    await expect.poll(async () => textOf(await claude.callTool({ name: 'list_tabs', arguments: {} }))).toContain('Test Shop Login');

    // A run that does not finish: a long result wait does not hold up the session's own actions, and stop ends it.
    const hanging = JSON.parse(textOf(await claude.callTool({ name: 'delegate_task', arguments: { model: 'Fake · gemma', task: 'dlg-hang Wait' } })));
    const waiting = claude.callTool({ name: 'get_delegate_result', arguments: { run: hanging.run, wait_seconds: 300 } });
    expect(textOf(await claude.callTool({ name: 'get_page', arguments: {} }))).toContain('Pay now');
    const stopped = JSON.parse(textOf(await claude.callTool({ name: 'stop_delegate', arguments: { run: hanging.run } })));
    expect(['stopping', 'done']).toContain(stopped.state);
    expect(JSON.parse(textOf(await waiting))).toMatchObject({ run: hanging.run, state: 'done', reason: 'aborted' });
    await expect.poll(() => model.aborted.length).toBe(1);

    // Codex's run stops when Codex exits.
    const theirsRun = JSON.parse(textOf(await codex.callTool({ name: 'delegate_task', arguments: { model: 'Fake · gemma', task: 'dlg-hang Wait' } })));
    expect(theirsRun.state).toBe('running');
    // Its model request is under way (a run stopped before it asked has nothing to abort).
    await expect.poll(() => model.hanging.length).toBe(2);
    await codex.close();
    await expect.poll(() => model.aborted.length, { timeout: 15_000 }).toBe(2);

    // The last connection is unchosen: delegate_task leaves the list, the kept runs' result and stop stay.
    await page.evaluate(async () => {
      const { settings } = await chrome.storage.local.get('settings');
      await chrome.storage.local.set({ settings: { ...settings, delegateModels: [] } });
    });
    await expect.poll(async () => (await claude.listTools()).tools.map((t) => t.name).filter((n) => n.includes('delegate'))).toEqual(['get_delegate_result', 'stop_delegate']);
  } finally {
    await codex.close().catch(() => {});
    await claude.close();
    await model.close();
  }
});

test('a delegated run shows in the panel, can be stopped there, and a finished one can be reported by the user', async ({ openPanel }) => {
  const model = await startDelegateModel();
  const settings = {
    providers: [{ id: 'fake', name: 'Fake', kind: 'openai', baseUrl: model.url, model: 'gemma' }],
    activeProviderId: 'fake',
    delegateModels: ['fake'],
    stepLimit: 10,
  };
  const { page, claude } = await bridge(openPanel, settings);
  try {
    await openSettings(page, 'mcp');
    await expect(page.getByTestId('delegate-runs')).toHaveCount(0);

    // A run in progress is listed as running; its stop button stops the model request.
    const hanging = JSON.parse(textOf(await claude.callTool({ name: 'delegate_task', arguments: { model: 'Fake · gemma', task: 'dlg-hang Wait' } })));
    const running = page.getByTestId('delegate-group-running').getByTestId('delegate-row');
    await expect(running).toHaveCount(1);
    await expect(running).toContainText('Claude Code');
    await expect(running).toContainText('Fake · gemma');
    await expect.poll(() => model.hanging.length).toBe(1);
    await page.getByTestId('delegate-stop').click();
    await expect(page.getByTestId('delegate-group-done').getByTestId('delegate-row')).toHaveAttribute('data-state', 'done');
    await expect(page.getByTestId('delegate-group-running')).toHaveCount(0);
    await expect.poll(() => model.aborted.length).toBe(1);
    // The requester sees the same ending.
    expect(JSON.parse(textOf(await claude.callTool({ name: 'get_delegate_result', arguments: { run: hanging.run, wait_seconds: 0 } })))).toMatchObject({ state: 'done', reason: 'aborted' });
    // A run the user stopped is not asked why it is stuck.
    await page.getByTestId('delegate-row-open').click();
    await expect(page.getByTestId('delegate-report-button')).toHaveCount(0);

    // A finished run whose last call failed: its steps and answer, then the report the user reads before anything leaves the panel.
    expect(textOf(await claude.callTool({ name: 'get_page', arguments: {} }))).toContain('Pay now');
    const startedText = textOf(await claude.callTool({ name: 'delegate_task', arguments: { model: 'Fake · gemma', task: 'dlg-stuck Click the button', tab: 'T1' } }));
    const started = JSON.parse(startedText);
    expect(started.run, startedText).toBeTruthy();
    await claude.callTool({ name: 'get_delegate_result', arguments: { run: started.run, wait_seconds: 60 } });
    const row = page.locator(`[data-run="${started.run}"]`);
    await row.getByTestId('delegate-row-open').click();
    await expect(page.getByTestId('delegate-steps').locator('li')).toHaveCount(1);
    await expect(page.getByTestId('delegate-answer')).toHaveText('Could not click.');
    const button = page.getByTestId('delegate-report-button');
    await expect(button).toHaveAttribute('data-state', 'ready');
    await button.click();
    const preview = await page.getByTestId('delegate-report-text').inputValue();
    expect(preview).toContain('Palinurus stuck report. Nothing was sent');
    expect(preview).not.toContain('Read the page');
    expect(preview).not.toContain(site.url);
    const href = await page.getByTestId('delegate-report-open').getAttribute('href');
    expect(href).toMatch(/^https:\/\/github\.com\/m-kim77\/palinurus\/issues\/new\?template=stuck-report\.yml/);
  } finally {
    await claude.close();
    await model.close();
  }
});

test('T2 can be read, clicked, typed into and captured while the user watches T5', async ({ openPanel }) => {
  const { page, claude } = await bridge(openPanel);
  const call = (name: string, args: Record<string, unknown> = {}) => claude.callTool({ name, arguments: args });
  try {
    await call('get_page');
    for (let i = 2; i <= 5; i++) {
      expect(textOf(await call('open_tab', { url: site.url + '/page2.html?slot=' + i }))).toContain('Opened T' + i);
    }
    const t2 = await tabIdOf(page, site.url + '/page2.html?slot=2');
    const t5 = await tabIdOf(page, site.url + '/page2.html?slot=5');
    for (const active of [t2, t5]) {
      await page.evaluate((id) => chrome.tabs.update(id, { active: true }), active);
      const snap = textOf(await call('get_page', { tab: 'T2' }));
      const ref = Number(/\[(\d+)\] textbox/.exec(snap)?.[1]);
      expect(ref, snap).toBeGreaterThan(0);
      expect((await call('click', { tab: 'T2', ref })).isError).toBeFalsy();
      const text = active === t2 ? 'visible' : 'behind';
      expect((await call('type', { tab: 'T2', ref, text })).isError).toBeFalsy();
      expect(textOf(await call('get_page', { tab: 'T2' }))).toContain(text);
      expect((await call('screenshot', { tab: 'T2' })).content).toContainEqual(expect.objectContaining({ type: 'image' }));
      expect(textOf(await call('list_tabs'))).toContain('T5');
      expect(await page.evaluate(async (id) => (await chrome.tabs.get(id)).active, active)).toBe(true);
    }
  } finally {
    await claude.close();
  }
});
