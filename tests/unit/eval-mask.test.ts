import { beforeEach, describe, expect, it, vi } from 'vitest';

// evaluate_js returns what a page script gives back: free text from the page, masked like any other
// page text under the policy of the page's own address.

let pageUrl = 'https://shop.example.com/cart';
let answer: object = {};
vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
  tabs: { onCreated: { addListener: () => {} }, onReplaced: { addListener: () => {}, removeListener: () => {} }, get: async () => ({ id: 5, url: pageUrl, title: 'Cart', status: 'complete' }) },
  scripting: { executeScript: async () => [{ frameId: 0, result: null }] },
});

const { debuggerManager } = await import('../../src/lib/browser/debugger');
const { BrowserController } = await import('../../src/lib/browser/actions');
const { executeTool } = await import('../../src/lib/agent/tools');

vi.spyOn(debuggerManager, 'attach').mockResolvedValue(undefined);
vi.spyOn(debuggerManager, 'send').mockImplementation(async (_tab: number, method: string) => (method === 'Runtime.evaluate' ? answer : {}) as never);

const run = (extra: object = {}) =>
  executeTool('evaluate_js', { expression: 'collect()' }, { browser: new BrowserController(5), folders: [], vision: false, toolGroups: { dev: true }, confirmEval: async () => true, ...extra } as never);

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';

beforeEach(() => {
  pageUrl = 'https://shop.example.com/cart';
});

describe('evaluate_js output is masked as page text', () => {
  it('hides credentials in a returned value and in a thrown message', async () => {
    answer = { result: { type: 'object', value: { user: 'kim', password: 'hunter2-real', auth: `Bearer ${JWT}`, next: `https://shop.example.com/cb?access_token=${JWT}` } } };
    const out = await run();
    expect(out.text).toContain('"user": "kim"');
    expect(out.text).not.toContain('hunter2-real');
    expect(out.text).not.toContain(JWT);

    answer = { exceptionDetails: { exception: { description: `Error: login failed for token=${JWT}` } } };
    const err = await run();
    expect(err.error).toBe(true);
    expect(err.text).not.toContain(JWT);
  });

  it('shows values as given on a site the user opened up, and still hides typed secrets there', async () => {
    answer = { result: { type: 'string', value: `password=hunter2-real typed=${'S3cret-typed!'}` } };
    const raw = await run({ rawRequestSites: ['shop.example.com'], activeSecrets: ['S3cret-typed!'] });
    expect(raw.text).toContain('password=hunter2-real');
    expect(raw.text).not.toContain('S3cret-typed!');
  });

  it('masks before cutting: a secret at the cut is not half shown', async () => {
    answer = { result: { type: 'string', value: `${'x'.repeat(3980)} password=hunter2-real` } };
    const out = await run();
    expect(out.text).not.toContain('hunter2');
  });
});
