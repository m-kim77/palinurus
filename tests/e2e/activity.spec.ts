import { randomBytes } from 'node:crypto';
import { expect, mockSettings, test } from './fixtures';
import { freePort, mcpClient, textOf } from './mcp-client';
import { startMockLLM, startSite } from './servers';

// The "AI at work" indicators, driven by a real MCP client: border, chip and cursor in the page,
// the side panel's list, the tab group's title; never in what the AI reads or sees.

let site: Awaited<ReturnType<typeof startSite>>;
let other: Awaited<ReturnType<typeof startSite>>;
let llm: Awaited<ReturnType<typeof startMockLLM>>;
test.beforeAll(async () => {
  site = await startSite();
  other = await startSite();
  llm = await startMockLLM();
});
test.afterAll(() => {
  site.close();
  other.close();
  llm.close();
});
test.beforeEach(() => {
  llm.requests.length = 0;
});

test('an MCP client shows who works where, out of the way of its own reading, clicks and screenshots', async ({ openPanel }) => {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const { page, target, tabId } = await openPanel(site.url + '/', { bridge: { enabled: true, port, token } });
  const claude = await mcpClient('claude-code', port, token);
  try {
    await expect(page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
    const snap = textOf(await claude.callTool({ name: 'get_page', arguments: {} }));
    const host = target.locator('[data-palinurus="activity"]');
    await expect(host).toHaveCount(1);
    await expect(host).toHaveAttribute('aria-hidden', 'true');
    // The chip's words are not in the snapshot or the page's text.
    expect(snap).not.toContain('Claude Code');
    expect(textOf(await claude.callTool({ name: 'get_page_text', arguments: {} }))).not.toContain('Claude Code');

    // The side panel says who works in which tab, and the tab group's title follows.
    await expect(page.getByTestId('activity-mcp')).toContainText('Claude Code');
    await expect(page.getByTestId('activity-mcp')).toContainText('get_page_text');
    await expect(page.getByTestId('activity-stop')).toHaveCount(0);
    // Who and what on one line, not split into rows.
    const what = await page.getByTestId('activity-mcp').locator('.activity-what').boundingBox();
    expect(what!.height).toBeLessThan(24);
    const groupTitle = () => page.evaluate(async (t) => {
      const g = (await chrome.tabs.get(t)).groupId;
      return g > 0 ? (await chrome.tabGroups.get(g)).title : '';
    }, tabId);
    await expect.poll(groupTitle).toMatch(/^Claude Code ① · /);

    // A screenshot is taken with the indicators hidden (the page sees the host's style change).
    await target.evaluate(() => {
      const h = document.querySelector('[data-palinurus="activity"]') as HTMLElement;
      const w = window as unknown as { seen: string[] };
      w.seen = [];
      new MutationObserver(() => w.seen.push(h.style.visibility)).observe(h, { attributes: true, attributeFilter: ['style'] });
    });
    await claude.callTool({ name: 'screenshot', arguments: {} });
    expect(await target.evaluate(() => (window as unknown as { seen: string[] }).seen)).toEqual(['hidden', 'visible']);

    // A click still lands on its button, the cursor having moved there first.
    const fresh = textOf(await claude.callTool({ name: 'get_page', arguments: {} }));
    const far = Number(/\[(\d+)\] button "Far away button"/.exec(fresh)?.[1]);
    expect(far).toBeGreaterThan(0);
    const clicked = textOf(await claude.callTool({ name: 'click', arguments: { ref: far } }));
    expect(clicked).toContain('Clicked');
    await expect(target.locator('#result')).toHaveText('Far button clicked');

    // Turning the bridge off takes the indicators away.
    await page.evaluate(async () => {
      const { settings } = await chrome.storage.local.get('settings');
      await chrome.storage.local.set({ settings: { ...settings, bridge: { ...settings.bridge, enabled: false } } });
    });
    await expect(host).toHaveCount(0);
    await expect(page.getByTestId('activity-bar')).toHaveCount(0);
  } finally {
    await claude.close();
  }
});

test('closing the side panel right after a call takes the border away', async ({ openPanel }) => {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const { page, target } = await openPanel(site.url + '/', { bridge: { enabled: true, port, token } });
  const claude = await mcpClient('claude-code', port, token);
  try {
    await expect(page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
    await claude.callTool({ name: 'get_page', arguments: {} });
    const host = target.locator('[data-palinurus="activity"]');
    await expect(host).toHaveCount(1);
    // Within the client's quiet time: only the background worker is left to clear it.
    await page.close();
    await expect(host).toHaveCount(0, { timeout: 5_000 });
  } finally {
    await claude.close();
  }
});

test('pressing Stop while the AI cursor is gliding cancels the pending click', async ({ openPanel }) => {
  const { page, target } = await openPanel(site.url + '/', mockSettings(llm.url));
  await page.getByTestId('chat-input').fill('scenario:far');
  await page.getByTestId('send').click();

  // Wait until the cursor glide begins in the target page (--ms is set when glideCursor runs),
  // then press Stop in the panel before the 320ms glide finishes.
  await target.waitForFunction(
    () => (document.querySelector('[data-palinurus="activity"]') as HTMLElement | null)?.style.getPropertyValue('--ms') !== '',
    undefined,
    { timeout: 15_000 },
  );
  await page.getByTestId('activity-stop').click();

  // Wait past the 320ms glide window to verify the click was never delivered.
  await page.waitForTimeout(450);
  await expect(target.locator('#result')).toHaveText('');
  await expect(page.getByTestId('send')).toBeVisible();
  await expect(page.getByTestId('activity-stop')).toHaveCount(0);
  await expect(page.locator('.msg.info', { hasText: '중단했습니다.' })).toBeVisible();
});

test('open_tab, switch_tab, and close_tab immediately update the activity border, panel tab, and Go to tab button', async ({ context, openPanel }) => {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const { page, target, tabId } = await openPanel(site.url + '/', { bridge: { enabled: true, port, token } });
  const claude = await mcpClient('claude-code', port, token);
  const activeTabId = () => page.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id);
  try {
    await expect(page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
    await claude.callTool({ name: 'get_page', arguments: {} });
    await expect(target.locator('[data-palinurus="activity"]')).toHaveCount(1);

    // open_tab moves the border, panel entry, and Go to tab button to T2 immediately.
    await claude.callTool({ name: 'open_tab', arguments: { url: site.url + '/page2.html' } });
    let target2 = context.pages().find((p) => p.url().includes('/page2.html'));
    if (!target2) {
      await expect.poll(() => context.pages().some((p) => p.url().includes('/page2.html'))).toBe(true);
      target2 = context.pages().find((p) => p.url().includes('/page2.html'))!;
    }
    const tab2Id: number = await page.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)!.id!, target2.url());
    await expect(target.locator('[data-palinurus="activity"]')).toHaveCount(0);
    await expect(target2.locator('[data-palinurus="activity"]')).toHaveCount(1);
    await expect(page.getByTestId('activity-mcp')).toContainText('Search');
    await expect(page.getByTestId('activity-mcp')).toContainText('open_tab');

    await page.evaluate((id) => chrome.tabs.update(id, { active: true }), tabId);
    await expect.poll(activeTabId).toBe(tabId);
    await page.getByTestId('activity-go').click();
    await expect.poll(activeTabId).toBe(tab2Id);

    // switch_tab back to T1 moves the border and Go to tab button back to T1.
    await claude.callTool({ name: 'switch_tab', arguments: { tab: 'T1' } });
    await expect(target2.locator('[data-palinurus="activity"]')).toHaveCount(0);
    await expect(target.locator('[data-palinurus="activity"]')).toHaveCount(1);
    await expect(page.getByTestId('activity-mcp')).toContainText('Test Shop Login');
    await page.getByTestId('activity-go').click();
    await expect.poll(activeTabId).toBe(tabId);

    // Refused switch_tab keeps activity on T1.
    const bad = await claude.callTool({ name: 'switch_tab', arguments: { tab: 'T99' } });
    expect(bad.isError).toBe(true);
    await expect(target.locator('[data-palinurus="activity"]')).toHaveCount(1);
    await expect(target2.locator('[data-palinurus="activity"]')).toHaveCount(0);
    await expect(page.getByTestId('activity-mcp')).toContainText('Test Shop Login');

    // close_tab on T2 while active moves activity back to T1 immediately without another tool call.
    await claude.callTool({ name: 'switch_tab', arguments: { tab: 'T2' } });
    await expect(target2.locator('[data-palinurus="activity"]')).toHaveCount(1);
    await claude.callTool({ name: 'close_tab', arguments: { tab: 'T2' } });
    await expect(target.locator('[data-palinurus="activity"]')).toHaveCount(1);
    await expect(page.getByTestId('activity-mcp')).toContainText('Test Shop Login');
    await expect(page.getByTestId('activity-mcp')).toContainText('close_tab');
    await page.bringToFront();
    await page.getByTestId('activity-go').click();
    await expect.poll(activeTabId).toBe(tabId);
  } finally {
    await claude.close();
  }
});

test('screen capture for image translation hides the active AI border and restores it', async ({ openPanel }) => {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const { page, target, tabId } = await openPanel(site.url + '/', {
    ...mockSettings(llm.url, { vision: true }),
    bridge: { enabled: true, port, token },
  });
  const claude = await mcpClient('claude-code', port, token);
  try {
    await expect(page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
    // Replace page with a pure-white viewport-sized canvas tainted by a cross-origin image so
    // image translation takes the background captureRect() path right over the border area.
    await target.evaluate(async (crossImgUrl) => {
      const img = new Image();
      img.src = crossImgUrl;
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error('cross-origin img failed'));
      });
      document.documentElement.style.cssText = 'margin:0;padding:0;background:#fff;';
      document.body.style.cssText = 'margin:0;padding:0;background:#fff;overflow:hidden;';
      document.body.innerHTML = '';
      const canvas = document.createElement('canvas');
      canvas.width = window.innerWidth;
      canvas.height = window.innerHeight;
      canvas.style.cssText = 'display:block;width:100vw;height:100vh;';
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(img, 0, 0);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#111111';
      ctx.fillRect(300, Math.floor(canvas.height / 2) - 4, 600, 8);
      document.body.appendChild(canvas);
    }, other.url + '/img/32x32.png');

    await claude.callTool({ name: 'get_page', arguments: {} });
    await expect(target.locator('[data-palinurus="activity"]')).toHaveCount(1);
    await target.bringToFront();

    await page.evaluate(async (id) => {
      await chrome.scripting.executeScript({ target: { tabId: id, allFrames: true }, files: ['translate.js'] });
      await chrome.tabs.sendMessage(id, { type: 'bp-tr', cmd: 'images-on' });
    }, tabId);

    const isImage = (r: any) => String(r.body.messages?.[0]?.content).includes('You read the text in images');
    await expect.poll(() => llm.requests.filter(isImage).length, { timeout: 15_000 }).toBeGreaterThan(0);

    const req = llm.requests.find(isImage)!;
    const dataUrl = req.body.messages
      .flatMap((m: any) => (Array.isArray(m.content) ? m.content : []))
      .find((p: any) => p.type === 'image_url')?.image_url?.url as string;
    expect(dataUrl).toMatch(/^data:image\//);

    // Sample edge pixels where the 3px border (1, 1) and 16px inset shadow (8, 8) sit: must be white, not tinted.
    const corners = await target.evaluate(async (url) => {
      const img = new Image();
      img.src = url;
      await new Promise<void>((r) => (img.onload = () => r()));
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext('2d')!;
      ctx.drawImage(img, 0, 0);
      const px = (x: number, y: number) => [...ctx.getImageData(x, y, 1, 1).data.slice(0, 3)];
      return { edge: px(1, 1), shadow: px(8, 8) };
    }, dataUrl);
    for (const ch of [...corners.edge, ...corners.shadow]) {
      expect(ch).toBeGreaterThan(245);
    }

    // Indicators are visible again after capture finishes.
    await expect
      .poll(() =>
        target.evaluate(() => getComputedStyle(document.querySelector('[data-palinurus="activity"]')!).visibility),
      )
      .toBe('visible');
  } finally {
    await claude.close();
  }
});
