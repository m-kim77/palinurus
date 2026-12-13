import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { freePort, mcpClient, textOf, type Content } from './mcp-client';

// What an ad blocker does to a frame (leaves Chrome's error page in it) against the screenshot privacy
// check, which refuses when a shown frame was left out of the hiding script. Request aborts stand in
// for the blocker. Every *.test host is its own site (and process) on 127.0.0.1.

type Fixtures = { openPanel: (u: string, s?: object) => Promise<{ page: Page; target: Page }> };
let server: Server;
let origin: string;
let port: number;
test.beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (url.pathname === '/page') {
      const src = url.searchParams.get('src') ?? '';
      const style = url.searchParams.get('hidden') ? 'display:none' : 'width:300px;height:200px';
      res.end(`<!doctype html><title>Blocked frame</title><h1>News</h1><p>Article text</p><iframe id="ad" src="${src}" style="${style}"></iframe>`);
      return;
    }
    res.end('<!doctype html><p>An ad</p><input type="text" name="q"><button>Buy</button>');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
  origin = `http://127.0.0.1:${port}`;
});
test.afterAll(() => server.close());

const AD_PATH = '/ad-banner.html';
const cases = [
  // The same frame, once visible and once display:none, on another site / on the page's own site.
  { name: 'a visible blocked frame of another site', src: `http://ads.test:${0}${AD_PATH}`, hidden: false },
  { name: 'the same frame hidden with display:none', src: `http://ads.test:${0}${AD_PATH}`, hidden: true },
  { name: 'a visible blocked frame of the page\'s own site', src: `${'ORIGIN'}${AD_PATH}`, hidden: false },
];

async function shoot(cs: (typeof cases)[number], { openPanel }: Pick<Fixtures, 'openPanel'>) {
  const src = cs.src.replace(':0/', `:${port}/`).replace('ORIGIN', origin);
  const bridgePort = await freePort();
  const token = randomBytes(32).toString('hex');
  // The panel page is the extension's own: it adds the blocking rule the way a content blocker does.
  const { page, target } = await openPanel(`${origin}/page?src=${encodeURIComponent(src)}${cs.hidden ? '&hidden=1' : ''}`, { bridge: { enabled: true, port: bridgePort, token } });
  const claude = await mcpClient('claude-code', bridgePort, token);
  try {
    await page.evaluate((path) => chrome.declarativeNetRequest.updateSessionRules({ addRules: [{ id: 1, priority: 1, action: { type: chrome.declarativeNetRequest.RuleActionType.BLOCK }, condition: { urlFilter: path, resourceTypes: [chrome.declarativeNetRequest.ResourceType.SUB_FRAME] } }] }), AD_PATH);
    await target.reload();
    await expect(page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
    await expect(target.locator('#ad')).toBeAttached();
    await target.waitForTimeout(1500); // let the blocked frame settle into its error page
    // Chrome shows its error page in the blocked frame.
    expect(target.frames().map((f) => f.url())).toContain('chrome-error://chromewebdata/');
    return await claude.callTool({ name: 'screenshot', arguments: {} });
  } finally {
    await claude.close();
  }
}

for (const cs of cases) {
  test(`screenshot with ${cs.name}`, async ({ openPanel }) => {
    const r = await shoot(cs, { openPanel });
    // Observed in real Chrome: all three are taken, so a blocked frame does not refuse screenshots
    // (the error page of an out-of-process frame is still listed by Page.getFrameTree).
    expect(r.isError, r.isError ? textOf(r) : '').toBeUndefined();
    expect((r.content as Content).some((c) => c.type === 'image')).toBe(true);
  });
}
