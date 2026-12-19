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

  it('matches a stable id and refuses to choose among duplicate buttons by snapshot order', () => {
    expect(matchMetaIndex(metas, { role: 'textbox', name: 'Changed label', tag: 'input', hint: 'email-field', hintAttr: 'id' })).toBe(2);
    expect(matchMetaIndex(metas, { role: 'button', name: 'Add to cart', tag: 'button', nth: 0 })).toBe(-1);
    expect(matchMetaIndex(metas.toReversed(), { role: 'button', name: 'Add to cart', tag: 'button', nth: 1 })).toBe(-1);
  });

  it.each(['data-testid', 'id'] as const)('requires a recorded %s even when role and name still match', (hintAttr) => {
    expect(matchMetaIndex(metas, { role: 'button', name: 'Submit', tag: 'button', hint: 'missing', hintAttr })).toBe(-1);
  });

  it('refuses duplicate hints with identical role and name even if the hint ordinal matches', () => {
    const edit = { role: 'button', name: 'Edit', tag: 'button', hint: 'row-edit', hintAttr: 'data-testid' } as const;
    expect(matchMetaIndex([{ ...edit, hintNth: 0 }, { ...edit, hintNth: 1 }], { ...edit, hintNth: 1 })).toBe(-1);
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

  it('resolves an unnamed input only when its type identifies a unique candidate', () => {
    const mixed: ElementMeta[] = [
      { role: 'textbox', name: '', tag: 'input', inputType: 'text', nth: 0 },
      { role: 'textbox', name: '', tag: 'input', inputType: 'password', nth: 1 },
      { role: 'textbox', name: '', tag: 'input', inputType: 'password', nth: 2 },
    ];
    expect(matchMetaIndex(mixed, mixed[0])).toBe(0);
    expect(matchMetaIndex(mixed, mixed[1])).toBe(-1);
    expect(matchMetaIndex(mixed, mixed[2])).toBe(-1);
  });

  it('returns -1 when 3 buttons share the same name and target has no nth, and never substitutes matches[wanted]', () => {
    const three: ElementMeta[] = [
      { role: 'button', name: 'Add', tag: 'button', nth: 0 },
      { role: 'button', name: 'Add', tag: 'button', nth: 1 },
      { role: 'button', name: 'Add', tag: 'button', nth: 2 },
    ];
    expect(matchMetaIndex(three, { role: 'button', name: 'Add', tag: 'button' })).toBe(-1);

    // Non-matching explicit nth must NOT fall back to matches[wanted]
    const shifted: ElementMeta[] = [
      { role: 'button', name: 'Add', tag: 'button', nth: 2 },
      { role: 'button', name: 'Add', tag: 'button', nth: 3 },
    ];
    expect(matchMetaIndex(shifted, { role: 'button', name: 'Add', tag: 'button', nth: 0 })).toBe(-1);
    expect(matchMetaIndex(shifted, { role: 'button', name: 'Add', tag: 'button', nth: 1 })).toBe(-1);
    expect(matchMetaIndex(shifted, { role: 'button', name: 'Add', tag: 'button', nth: 2 })).toBe(-1);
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
      folders: () => [],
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

  it.each([undefined, 'https://shop.example/'])('retries failed replay checks only from a reset start page (%s)', async (startUrl) => {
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
      meta: [{ role: 'button', name: 'Continue', tag: 'button', nth: 0 }],
    });
    const click = vi.spyOn(BrowserController.prototype, 'click').mockResolvedValue('');
    const navigate = vi.spyOn(BrowserController.prototype, 'navigate').mockResolvedValue('');
    vi.spyOn(BrowserController.prototype, 'settle').mockResolvedValue(undefined);
    const checkSpy = vi.spyOn(BrowserController.prototype, 'checkCase').mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    vi.spyOn(BrowserController.prototype, 'screenshot').mockResolvedValue('');

    const fetchMock = vi.fn(async (_url, _init) =>
      new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Result: PASS - recovered via LLM' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const caseText = 'Continue flow\nCheck text: Receipt confirmed';
    const replayScripts = new Map<string, Step[]>([[caseText, [{ action: 'click', target: { role: 'button', name: 'Continue', tag: 'button', nth: 0 } }]]]);

    const results = await runBatch({
      cases: [{ id: 'c1', title: 'Continue flow', text: caseText }],
      startUrl,
      provider: { id: 'p', name: 'Mock', kind: 'openai', baseUrl: 'http://mock/v1', model: 'm' },
      tabId: 9,
      folders: () => [],
      attachPage: false,
      replayScripts,
      replayLocateTimeoutMs: 50,
      signal: new AbortController().signal,
      onUpdate: () => {},
    });

    expect(click).toHaveBeenCalledTimes(1);
    expect(results[0].script).toEqual(replayScripts.get(caseText));
    if (startUrl) {
      expect(navigate.mock.calls).toEqual([[startUrl], [startUrl]]);
      expect(checkSpy).toHaveBeenCalledTimes(2);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][1].body).toMatch(/1 step/i);
      expect(results[0].status).toBe('pass');
      expect(results[0].replayFallback).toBeTruthy();
    } else {
      expect(checkSpy).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(results[0]).toMatchObject({ status: 'fail', replayed: true, verdict: expect.stringMatching(/FAIL.*1/) });
    }
  });

  it.each([200, 503])('attributes a replay verdict call to its model (HTTP %i) and marks cases without a verdict UNVERIFIED', async (status) => {
    stubChrome();
    const { BrowserController } = await import('../../src/lib/browser/actions');
    const { runBatch } = await import('../../src/lib/agent/batch');
    const usage = vi.spyOn(await import('../../src/lib/usage/store'), 'appendUsageRecord').mockResolvedValue();

    vi.spyOn(BrowserController.prototype, 'snapshot').mockResolvedValue({
      url: 'https://shop.example/done',
      title: 'Done',
      scrollY: 0,
      scrollHeight: 800,
      viewportHeight: 800,
      viewportWidth: 1200,
      elements: [],
      omitted: 0,
      text: 'Welcome aboard',
      textTruncated: false,
      meta: [{ role: 'button', name: 'Next', tag: 'button', nth: 0 }],
    });
    vi.spyOn(BrowserController.prototype, 'click').mockResolvedValue('');
    vi.spyOn(BrowserController.prototype, 'settle').mockResolvedValue(undefined);
    vi.spyOn(BrowserController.prototype, 'screenshot').mockResolvedValue('');

    const caseText = 'Click Next and confirm welcome banner appears';
    const replayScripts = new Map<string, Step[]>([[caseText, [{ action: 'click', target: { role: 'button', name: 'Next', tag: 'button', nth: 0 } }]]]);

    // 1) Without LLM -> UNVERIFIED (unknown), NOT pass
    const noLlm = await runBatch({
      cases: [{ id: 'c1', title: 'Click Next', text: caseText }],
      tabId: 9,
      folders: () => [],
      attachPage: false,
      replayScripts,
      replayLocateTimeoutMs: 50,
      signal: new AbortController().signal,
      onUpdate: () => {},
    });
    expect(noLlm[0].status).toBe('unknown');
    expect(noLlm[0].verdict).toMatch(/UNVERIFIED/i);
    expect(usage).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'replay (no LLM)', providerKind: 'replay', llmCalls: 0 }));

    // 2) With LLM -> 1 short verdict call with page snapshot & case text (no tool defs)
    const bodies: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Result: PASS - welcome banner visible' } }], usage: { prompt_tokens: 25, completion_tokens: 8 } }), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );
    const withLlm = await runBatch({
      cases: [{ id: 'c1', title: 'Click Next', text: caseText }],
      provider: { id: 'p', name: 'Mock', kind: 'openai', baseUrl: 'http://mock/v1', model: 'm' },
      tabId: 9,
      folders: () => [],
      attachPage: false,
      replayScripts,
      replayLocateTimeoutMs: 50,
      signal: new AbortController().signal,
      onUpdate: () => {},
    });
    expect(bodies).toHaveLength(1);
    expect(bodies[0].tools).toBeUndefined();
    expect(JSON.stringify(bodies[0].messages)).toContain('Welcome aboard');
    expect(withLlm[0].status).toBe(status === 200 ? 'pass' : 'unknown');
    expect(withLlm[0].replayed).toBe(true);
    expect(usage).toHaveBeenLastCalledWith(expect.objectContaining({
      reason: 'replay', model: 'm', providerKind: 'openai', llmCalls: 1,
      promptTokens: status === 200 ? 25 : 0, outputTokens: status === 200 ? 8 : 0,
    }));
  });

  it('blocks risky click/Enter/submit during unattended replay without calling click or falling back to LLM', async () => {
    stubChrome();
    const { BrowserController } = await import('../../src/lib/browser/actions');
    const { runBatch, summarize } = await import('../../src/lib/agent/batch');

    vi.spyOn(BrowserController.prototype, 'snapshot').mockResolvedValue({
      url: 'https://shop.example/checkout',
      title: 'Checkout',
      scrollY: 0,
      scrollHeight: 800,
      viewportHeight: 800,
      viewportWidth: 1200,
      elements: [],
      omitted: 0,
      text: '',
      textTruncated: false,
      meta: [{ role: 'button', name: 'Pay now', tag: 'button', nth: 0 }],
    });
    const clickSpy = vi.spyOn(BrowserController.prototype, 'click').mockResolvedValue('');
    vi.spyOn(BrowserController.prototype, 'screenshot').mockResolvedValue('failure screenshot');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const caseText = 'Pay order\nCheck text: Done';
    const replayScripts = new Map<string, Step[]>([[caseText, [{ action: 'click', target: { role: 'button', name: 'Pay now', tag: 'button', nth: 0 } }]]]);

    const results = await runBatch({
      cases: [{ id: 'c1', title: 'Pay order', text: caseText }, { id: 'c2', title: 'Next', text: 'Next' }],
      stopOnFail: true,
      provider: { id: 'p', name: 'Mock', kind: 'openai', baseUrl: 'http://mock/v1', model: 'm' },
      tabId: 9,
      folders: () => [],
      attachPage: false,
      replayScripts,
      replayLocateTimeoutMs: 50,
      signal: new AbortController().signal,
      onUpdate: () => {},
    });

    expect(clickSpy).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(results[0]).toMatchObject({ status: 'fail', screenshot: 'failure screenshot', verdict: expect.stringMatching(/무인|unattended/i) });
    expect(results[0].replayed).toBeUndefined();
    expect(results[1].status).toBe('pending');
    expect(summarize(results)).toMatchObject({ fail: 1, stopped: 1 });
  });

  it.each([undefined, 'https://shop.example/'])('replaces saved steps only when the fallback records from the start page (%s)', async (startUrl) => {
    stubChrome();
    const { BrowserController } = await import('../../src/lib/browser/actions');
    const { runBatch } = await import('../../src/lib/agent/batch');

    let snapCall = 0;
    vi.spyOn(BrowserController.prototype, 'navigate').mockResolvedValue('');
    vi.spyOn(BrowserController.prototype, 'pressKey').mockResolvedValue(undefined);
    vi.spyOn(BrowserController.prototype, 'snapshot').mockImplementation(async () => {
      snapCall += 1;
      return {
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
        // Step 1 succeeds, Step 2 missing -> triggers fallback after 1 step
        meta: snapCall === 1 ? [{ role: 'button', name: 'Step 1', tag: 'button', nth: 0 }] : [],
      };
    });
    vi.spyOn(BrowserController.prototype, 'click').mockResolvedValue('');
    vi.spyOn(BrowserController.prototype, 'settle').mockResolvedValue(undefined);

    const bodies: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        const message = bodies.length === 1
          ? { role: 'assistant', tool_calls: [{ id: 'end', function: { name: 'press_key', arguments: '{"key":"End"}' } }] }
          : { role: 'assistant', content: 'Result: PASS' };
        return new Response(JSON.stringify({ choices: [{ message }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );

    const caseText = 'Two steps';
    const replayScripts = new Map<string, Step[]>([
      [
        caseText,
        [
          { action: 'click', target: { role: 'button', name: 'Step 1', tag: 'button', nth: 0 } },
          { action: 'click', target: { role: 'button', name: 'Missing Step 2', tag: 'button', nth: 0 } },
        ],
      ],
    ]);

    const res = await runBatch({
      cases: [{ id: 'c1', title: 'Two steps', text: caseText }],
      startUrl,
      provider: { id: 'p', name: 'Mock', kind: 'openai', baseUrl: 'http://mock/v1', model: 'm' },
      tabId: 9,
      folders: () => [],
      attachPage: false,
      replayScripts,
      replayLocateTimeoutMs: 30,
      signal: new AbortController().signal,
      onUpdate: () => {},
    });
    expect(res[0].status).toBe('pass');
    expect(res[0].toolErrors).toEqual([]);
    expect(bodies).toHaveLength(2);
    expect(JSON.stringify(bodies[0].messages)).toMatch(/1단계|1 step/i);
    const expected = startUrl ? [{ action: 'press', value: 'End', dialog: false }] : replayScripts.get(caseText);
    expect(findSavedScripts(res).get(caseText)).toEqual(expected);

    // clear-site-data on chrome://newtab without startUrl records a warning on the case result
    (chrome.tabs as any).get = async () => ({ id: 9, url: 'chrome://newtab/', title: 'New Tab', status: 'complete' });
    const warnRes = await runBatch({
      cases: [{ id: 'c2', title: 'Newtab clear', text: 'Check page' }],
      provider: { id: 'p', name: 'Mock', kind: 'openai', baseUrl: 'http://mock/v1', model: 'm' },
      tabId: 9,
      folders: () => [],
      attachPage: false,
      resetMode: 'clear-site-data',
      signal: new AbortController().signal,
      onUpdate: () => {},
    });
    expect(warnRes[0].warning).toMatch(/chrome:\/\/newtab|지우지 못|clear site data/i);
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
      folders: () => [],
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

  it('replaySteps checks the live vault before filling, so locking during a run stops the fill', async () => {
    const fillSaved = vi.fn(async () => {});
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
      fillSaved,
      tab: async () => ({ url: 'https://a.test' }),
    } as any;
    const steps: Step[] = [{ action: 'type', target: { role: 'textbox', name: 'Password', tag: 'input', inputType: 'password' }, secret: true, secretKey: 'login_pw' }];
    const copiedAtRunStart = [{ key: 'login_pw', label: 'PW', value: 'S3cr3t!', kind: 'secret' as const, origins: ['https://a.test'] }];

    const out = await replaySteps({
      browser: fakeBrowser,
      steps,
      vault: copiedAtRunStart,
      resolveVault: async () => null,
      signal: new AbortController().signal,
      locateTimeoutMs: 30,
    });

    expect(out.ok).toBe(false);
    expect(out.fallbackReason).toContain('login_pw');
    expect(fillSaved).not.toHaveBeenCalled();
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
