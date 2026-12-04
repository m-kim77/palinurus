// The settings hold API keys and the MCP token. A script running in a web page's process (a
// content script) must not be able to read the extension's storage.
import { expect, test } from './fixtures';
import { startSite } from './servers';

test('a content script cannot read the stored settings', async ({ openPanel }) => {
  const site = await startSite();
  const { page, tabId } = await openPanel(site.url + '/', { providers: [{ id: 'a', name: 'A', kind: 'openai', baseUrl: 'http://127.0.0.1:1', model: 'm', apiKey: 'sk-secret' }] });
  const read = await page.evaluate(async (id) => {
    const [r] = await chrome.scripting.executeScript({
      target: { tabId: id },
      func: async () => {
        try {
          return JSON.stringify(await chrome.storage.local.get(null));
        } catch (e) {
          return `refused: ${(e as Error).message}`;
        }
      },
    });
    return String(r.result);
  }, tabId);
  expect(read).toMatch(/^refused: /);
  expect(read).not.toContain('sk-secret');
  site.close();
});
