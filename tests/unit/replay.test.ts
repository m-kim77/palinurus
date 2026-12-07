import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ElementMeta } from '../../src/lib/browser/injected';
import type { Step } from '../../src/lib/agent/steps';

vi.stubGlobal('chrome', {
  debugger: {
    onEvent: { addListener: () => {} },
    onDetach: { addListener: () => {} },
  },
  tabs: { onCreated: { addListener: () => {} } },
});

const { findSavedScripts, matchMetaIndex, replaySteps } = await import('../../src/lib/agent/replay');

describe('matchMetaIndex element locator resolution', () => {
  const metas: ElementMeta[] = [
    { role: 'button', name: 'Add to cart', tag: 'button', nth: 0 },
    { role: 'button', name: 'Add to cart', tag: 'button', nth: 1, hint: 'add-second', hintAttr: 'data-testid' },
    { role: 'textbox', name: 'Email', tag: 'input', inputType: 'email', hint: 'email-field', hintAttr: 'id' },
    { role: 'textbox', name: '', tag: 'input', inputType: 'password', nth: 0 },
    { role: 'button', name: 'Submit', tag: 'button', frames: ['iframe#checkout'] },
    { role: 'button', name: 'Submit', tag: 'button' },
  ];

  it('matches by data-testid first even when role+name are duplicated', () => {
    const idx = matchMetaIndex(metas, { role: 'button', name: 'Other', tag: 'button', hint: 'add-second', hintAttr: 'data-testid' });
    expect(idx).toBe(1);
  });

  it('matches by stable id and by role+name+nth', () => {
    expect(matchMetaIndex(metas, { role: 'textbox', name: 'Changed label', tag: 'input', hint: 'email-field', hintAttr: 'id' })).toBe(2);
    expect(matchMetaIndex(metas, { role: 'button', name: 'Add to cart', tag: 'button', nth: 0 })).toBe(0);
    expect(matchMetaIndex(metas, { role: 'button', name: 'Add to cart', tag: 'button', nth: 1 })).toBe(1);
  });

  it('scopes matches strictly to matching iframe chains', () => {
    expect(matchMetaIndex(metas, { role: 'button', name: 'Submit', tag: 'button', frames: ['iframe#checkout'] })).toBe(4);
    expect(matchMetaIndex(metas, { role: 'button', name: 'Submit', tag: 'button' })).toBe(5);
    expect(matchMetaIndex(metas, { role: 'button', name: 'Submit', tag: 'button', frames: ['iframe#other'] })).toBe(-1);
  });

  it('matches unnamed password inputs by role + tag + inputType without out-of-bounds wrap', () => {
    expect(matchMetaIndex(metas, { role: 'textbox', name: '', tag: 'input', inputType: 'password', nth: 0 })).toBe(3);
    // Out-of-bounds nth must return -1 instead of clicking index 0.
    expect(matchMetaIndex(metas, { role: 'button', name: 'Add to cart', tag: 'button', nth: 5 })).toBe(-1);
  });

  it('uses recorded meta.nth accurately when unnamed inputs share role across input types', () => {
    const mixed: ElementMeta[] = [
      { role: 'textbox', name: '', tag: 'input', inputType: 'text', nth: 0 },
      { role: 'textbox', name: '', tag: 'input', inputType: 'password', nth: 1 },
      { role: 'textbox', name: '', tag: 'input', inputType: 'password', nth: 2 },
    ];
    expect(matchMetaIndex(mixed, { role: 'textbox', name: '', tag: 'input', inputType: 'password', nth: 1 })).toBe(1);
    expect(matchMetaIndex(mixed, { role: 'textbox', name: '', tag: 'input', inputType: 'password', nth: 2 })).toBe(2);
  });
});

describe('LLM-free replay and automatic LLM fallback', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function stubChrome() {
    vi.stubGlobal('chrome', {
      debugger: {
        onEvent: { addListener: () => {} },
        onDetach: { addListener: () => {} },
        attach: async () => {},
        detach: async () => {},
        sendCommand: async () => ({}),
      },
      tabs: {
        onCreated: { addListener: () => {} },
        onActivated: { addListener: () => {} },
        onRemoved: { addListener: () => {} },
        onUpdated: { addListener: () => {}, removeListener: () => {} },
        query: async () => [],
        get: async () => ({ id: 9, url: 'https://shop.example/', title: 'Shop', status: 'complete' }),
        update: async () => {},
        reload: async () => {},
      },
      webRequest: {
        onResponseStarted: { addListener: () => {}, removeListener: () => {} },
      },
    });
  }

  it('replays a previously passed case without calling fetch (LLM) and verifies case checks', async () => {
    stubChrome();
    const { BrowserController } = await import('../../src/lib/browser/actions');
    const { runBatch } = await import('../../src/lib/agent/batch');

    const actions: string[] = [];
    vi.spyOn(BrowserController.prototype, 'snapshot').mockResolvedValue({
      url: 'https://shop.example/',
      title: 'Shop',
      scrollY: 0,
      scrollHeight: 800,
      viewportHeight: 800,
      viewportWidth: 1200,
      elements: [],
      omitted: 0,
      text: 'Welcome',
      textTruncated: false,
      meta: [
        { role: 'textbox', name: 'Search', tag: 'input', inputType: 'text', hint: 'q', hintAttr: 'name' },
        { role: 'button', name: 'Go', tag: 'button', hint: 'go-btn', hintAttr: 'data-testid' },
      ],
    });
    vi.spyOn(BrowserController.prototype, 'type').mockImplementation(async (ref, text) => {
      actions.push(`type:${ref}:${text}`);
      return '';
    });
    vi.spyOn(BrowserController.prototype, 'click').mockImplementation(async (ref) => {
      actions.push(`click:${ref}`);
      return '';
    });
    vi.spyOn(BrowserController.prototype, 'settle').mockResolvedValue(undefined);
    vi.spyOn(BrowserController.prototype, 'checkCase').mockResolvedValue(true);

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const savedStep: Step[] = [
      { action: 'type', target: { role: 'textbox', name: 'Search', tag: 'input', hint: 'q', hintAttr: 'name' }, value: 'macbook' },
      { action: 'click', target: { role: 'button', name: 'Go', tag: 'button', hint: 'go-btn', hintAttr: 'data-testid' } },
    ];
    const caseText = 'Search macbook\nCheck text: MacBook Pro';
    const replayScripts = new Map([[caseText, savedStep]]);

    const results = await runBatch({
      cases: [{ id: 'c1', title: 'Search macbook', text: caseText }],
      provider: { id: 'p', name: 'Mock', kind: 'openai', baseUrl: 'http://mock/v1', model: 'm' },
      tabId: 9,
      folders: [],
      attachPage: false,
      replayScripts,
      replayLocateTimeoutMs: 50,
      signal: new AbortController().signal,
      onUpdate: () => {},
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(actions).toEqual(['type:1:macbook', 'click:2']);
    expect(results[0].status).toBe('pass');
    expect(results[0].replayed).toBe(true);
  });

  it('marks case FAIL without falling back to LLM when replay steps succeed but an explicit Check fails', async () => {
    stubChrome();
    const { BrowserController } = await import('../../src/lib/browser/actions');
    const { runBatch } = await import('../../src/lib/agent/batch');

    vi.spyOn(BrowserController.prototype, 'snapshot').mockResolvedValue({
      url: 'https://shop.example/',
      title: 'Shop',
      scrollY: 0,
      scrollHeight: 800,
      viewportHeight: 800,
      viewportWidth: 1200,
      elements: [],
      omitted: 0,
      text: '',
      textTruncated: false,
      meta: [{ role: 'button', name: 'Pay', tag: 'button' }],
    });
    vi.spyOn(BrowserController.prototype, 'click').mockResolvedValue('');
    vi.spyOn(BrowserController.prototype, 'settle').mockResolvedValue(undefined);
    vi.spyOn(BrowserController.prototype, 'checkCase').mockResolvedValue(false);
    vi.spyOn(BrowserController.prototype, 'screenshot').mockResolvedValue('');

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const caseText = 'Pay order\nCheck text: Receipt confirmed';
    const replayScripts = new Map<string, Step[]>([[caseText, [{ action: 'click', target: { role: 'button', name: 'Pay', tag: 'button' } }]]]);

    const results = await runBatch({
      cases: [{ id: 'c1', title: 'Pay order', text: caseText }],
      provider: { id: 'p', name: 'Mock', kind: 'openai', baseUrl: 'http://mock/v1', model: 'm' },
      tabId: 9,
      folders: [],
      attachPage: false,
      replayScripts,
      replayLocateTimeoutMs: 50,
      signal: new AbortController().signal,
      onUpdate: () => {},
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(results[0].status).toBe('fail');
    expect(results[0].replayed).toBe(true);
  });

  it('automatically falls back to the LLM when a recorded element is missing from the page', async () => {
    stubChrome();
    const { BrowserController } = await import('../../src/lib/browser/actions');
    const { runBatch } = await import('../../src/lib/agent/batch');

    vi.spyOn(BrowserController.prototype, 'snapshot').mockResolvedValue({
      url: 'https://shop.example/',
      title: 'Shop',
      scrollY: 0,
      scrollHeight: 800,
      viewportHeight: 800,
      viewportWidth: 1200,
      elements: [],
      omitted: 0,
      text: '',
      textTruncated: false,
      meta: [], // recorded button is gone!
    });
    vi.spyOn(BrowserController.prototype, 'settle').mockResolvedValue(undefined);

    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Result: PASS - found renamed button' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const caseText = 'Click checkout';
    const replayScripts = new Map<string, Step[]>([
      [caseText, [{ action: 'click', target: { role: 'button', name: 'Old Checkout', tag: 'button', hint: 'old-btn', hintAttr: 'data-testid' } }]],
    ]);

    const results = await runBatch({
      cases: [{ id: 'c1', title: 'Click checkout', text: caseText }],
      provider: { id: 'p', name: 'Mock', kind: 'openai', baseUrl: 'http://mock/v1', model: 'm' },
      tabId: 9,
      folders: [],
      attachPage: false,
      replayScripts,
      replayLocateTimeoutMs: 30,
      signal: new AbortController().signal,
      onUpdate: () => {},
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(results[0].status).toBe('pass');
    expect(results[0].replayed).toBeUndefined();
    expect(results[0].replayFallback).toBeTruthy();
  });

  it('findSavedScripts picks the newest passing script per case text', () => {
    const oldStep: Step[] = [{ action: 'wait', seconds: 1 }];
    const newStep: Step[] = [{ action: 'wait', seconds: 2 }];
    const base = { id: 'c1', title: 'A', text: 'Case A', verdict: '', answer: '', steps: 1, secs: 1, tools: [], toolErrors: [], netErrors: [], jsErrors: [] };
    const map = findSavedScripts(
      [{ ...base, status: 'fail', script: oldStep }],
      [
        { meta: { model: 'm', startedAt: 2 }, results: [{ ...base, status: 'pass', script: newStep }] },
        { meta: { model: 'm', startedAt: 1 }, results: [{ ...base, status: 'pass', script: oldStep }] },
      ],
    );
    expect(map.get('Case A')).toEqual(newStep);
  });

  it('replaySteps enforces vault entry lookup for fill_saved steps', async () => {
    const fakeBrowser = {
      tabId: 9,
      snapshot: async () => ({
        url: 'https://a.test',
        title: 'A',
        scrollY: 0,
        scrollHeight: 100,
        viewportHeight: 100,
        viewportWidth: 100,
        elements: [],
        omitted: 0,
        text: '',
        textTruncated: false,
        meta: [{ role: 'textbox', name: 'Password', tag: 'input', inputType: 'password' }],
      }),
      refOriginInfo: async () => ({ ok: true, origin: 'https://a.test', isPassword: true }),
      fillSaved: vi.fn(async () => {}),
      tab: async () => ({ url: 'https://a.test' }),
    } as any;

    const steps: Step[] = [{ action: 'type', target: { role: 'textbox', name: 'Password', tag: 'input', inputType: 'password' }, secret: true, secretKey: 'login_pw' }];

    // Vault locked -> fallback cleanly.
    const locked = await replaySteps({ browser: fakeBrowser, steps, vault: undefined, signal: new AbortController().signal, locateTimeoutMs: 30 });
    expect(locked.ok).toBe(false);
    expect(locked.fallbackReason).toContain('login_pw');

    // Vault unlocked -> calls browser.fillSaved with requirePassword=true.
    const unlocked = await replaySteps({
      browser: fakeBrowser,
      steps,
      vault: [{ key: 'login_pw', label: 'PW', value: 'S3cr3t!', kind: 'secret', origins: ['https://a.test'] }],
      signal: new AbortController().signal,
      locateTimeoutMs: 30,
    });
    expect(unlocked.ok).toBe(true);
    expect(fakeBrowser.fillSaved).toHaveBeenCalledWith(1, 'S3cr3t!', {
      requirePassword: true,
      allowedOrigins: ['https://a.test'],
      submit: false,
    });
    expect(unlocked.secrets.has('S3cr3t!')).toBe(true);
  });

  it('replaySteps handles goto via step.value and resolves drag source+dest in a single snapshot', async () => {
    let snapCount = 0;
    const fakeBrowser = {
      tabId: 9,
      navigate: vi.fn(async () => ''),
      settle: vi.fn(async () => {}),
      snapshot: vi.fn(async () => {
        snapCount++;
        return {
          url: 'https://a.test',
          title: 'A',
          scrollY: 0,
          scrollHeight: 100,
          viewportHeight: 100,
          viewportWidth: 100,
          elements: [],
          omitted: 0,
          text: '',
          textTruncated: false,
          meta: [
            { role: 'button', name: 'Card A', tag: 'div', hint: 'card-a', hintAttr: 'data-testid' },
            { role: 'region', name: 'Done', tag: 'div', hint: 'col-done', hintAttr: 'data-testid' },
          ],
        };
      }),
      drag: vi.fn(async () => ''),
      tab: async () => ({ url: 'https://a.test' }),
    } as any;

    const steps: Step[] = [
      { action: 'goto', value: 'https://a.test/board' },
      {
        action: 'drag',
        target: { role: 'button', name: 'Card A', tag: 'div', hint: 'card-a', hintAttr: 'data-testid' },
        toTarget: { role: 'region', name: 'Done', tag: 'div', hint: 'col-done', hintAttr: 'data-testid' },
      },
    ];
    const out = await replaySteps({ browser: fakeBrowser, steps, signal: new AbortController().signal, locateTimeoutMs: 30 });
    expect(out.ok).toBe(true);
    expect(fakeBrowser.navigate).toHaveBeenCalledWith('https://a.test/board');
    expect(snapCount).toBe(1); // single snapshot for both fromRef and toRef!
    expect(fakeBrowser.drag).toHaveBeenCalledWith(1, { toRef: 2 });
  });
});
