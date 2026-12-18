import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createSuite,
  deleteSuite,
  duplicateSuite,
  getActiveSuite,
  mergeExternalStoreUpdate,
  mergeImportedSuites,
  migrateAutomationStore,
  pendingSuiteWrite,
  renameSuite,
  sanitizeSuitesForBackup,
  selectSuite,
  updateSuite,
} from '../../src/lib/agent/suites';

describe('automation suites migration & CRUD', () => {
  it('migrates legacy single-suite storage into the default suite', () => {
    const legacy = {
      text: '로그인 확인\n\n장바구니 확인',
      startUrl: 'https://shop.example/',
      useStartUrl: true,
      stopOnFail: true,
      results: [{ id: 'case-1', title: '로그인 확인', text: '로그인 확인', status: 'pass', verdict: 'PASS', answer: '', steps: 1, secs: 1, tools: [], toolErrors: [], netErrors: [], jsErrors: [] }],
      meta: { model: 'qwen3', startedAt: 1000 },
      history: [{ meta: { model: 'qwen3', startedAt: 1000 }, results: [] }],
    };
    const store = migrateAutomationStore(legacy);
    expect(store.suites).toHaveLength(1);
    const s = getActiveSuite(store);
    expect(s.id).toBe('default');
    expect(s.text).toBe(legacy.text);
    expect(s.startUrl).toBe('https://shop.example/');
    expect(s.useStartUrl).toBe(true);
    expect(s.stopOnFail).toBe(true);
    expect(s.resetMode).toBe('none');
    expect(s.results).toHaveLength(1);
    expect(s.history).toHaveLength(1);
  });

  it('creates, renames, duplicates, switches, and deletes suites while keeping at least one', () => {
    let store = migrateAutomationStore(undefined);
    expect(store.suites).toHaveLength(1);
    // Deleting the only suite is a no-op.
    expect(deleteSuite(store, store.activeSuiteId).suites).toHaveLength(1);

    store = updateSuite(store, store.activeSuiteId, { text: 'Case A', resetMode: 'clear-site-data' });
    store = createSuite(store, 'Checkout');
    expect(store.suites).toHaveLength(2);
    expect(getActiveSuite(store).name).toBe('Checkout');

    store = renameSuite(store, store.activeSuiteId, 'Checkout Flow');
    expect(getActiveSuite(store).name).toBe('Checkout Flow');

    store = duplicateSuite(store, 'default');
    expect(store.suites).toHaveLength(3);
    expect(getActiveSuite(store).text).toBe('Case A');
    expect(getActiveSuite(store).resetMode).toBe('clear-site-data');

    const dupId = store.activeSuiteId;
    store = deleteSuite(store, dupId);
    expect(store.suites).toHaveLength(2);
    expect(store.suites.some((s) => s.id === dupId)).toBe(false);

    store = selectSuite(store, 'default');
    expect(store.activeSuiteId).toBe('default');
  });

  it('sanitizes suites for backup and merges imported suites without losing existing history', () => {
    let store = migrateAutomationStore({
      text: 'Old case',
      history: [{ meta: { model: 'm', startedAt: 1 }, results: [] }],
    });
    const backup = sanitizeSuitesForBackup(store.suites);
    expect((backup[0] as any).history).toBeUndefined();
    expect((backup[0] as any).results).toBeUndefined();

    const identical = mergeImportedSuites(store, { suites: backup });
    expect(identical.suites).toEqual(store.suites);

    const imported = {
      activeSuiteId: 'default',
      suites: [
        { id: 'default', name: 'Updated Default', text: 'Updated case', startUrl: 'https://a.test/', useStartUrl: true, stopOnFail: false, resetMode: 'clear-site-data', setupCase: '' },
        { id: 's2', name: 'Smoke', text: 'Smoke case', startUrl: '', useStartUrl: false, stopOnFail: false, resetMode: 'setup-once', setupCase: 'Login first' },
      ],
    };
    store = mergeImportedSuites(store, imported);
    // Independent installations both use "default". Its history belongs to the local case.
    expect(store.suites).toHaveLength(3);
    expect(store.suites[0]).toMatchObject({ id: 'default', text: 'Old case' });
    expect(store.suites[0].history).toHaveLength(1);
    expect(getActiveSuite(store)).toMatchObject({ name: 'Updated Default (imported)', text: 'Updated case' });
    expect(store.activeSuiteId).not.toBe('default');
    expect(getActiveSuite(store).history).toBeUndefined();
    expect(store.suites[2]).toMatchObject({ name: 'Smoke', resetMode: 'setup-once', setupCase: 'Login first' });
  });

  it.each(['Checkout', 'Checkout (imported)'])('reuses the active suite when the same conflicting backup is imported twice (%s)', (name) => {
    const local = migrateAutomationStore({ text: 'Local case' });
    const backup = { activeSuiteId: 'default', suites: [{ id: 'default', name, text: 'Backup case' }] };
    const first = mergeImportedSuites(local, backup);
    const imported = getActiveSuite(first);
    expect(imported.name).toBe('Checkout (imported)');
    const second = mergeImportedSuites(selectSuite(first, 'default'), backup);
    expect(second.suites).toHaveLength(2);
    expect(second.suites).toEqual(first.suites);
    expect(second.activeSuiteId).toBe(imported.id);
  });

  it('selects a matching local definition even when the incoming ID is unused', () => {
    const local = createSuite(migrateAutomationStore({ text: 'Other case' }), 'Checkout');
    const checkout = getActiveSuite(local);
    const incoming = { ...checkout, id: 'unused', name: 'Checkout (imported)' };
    const merged = mergeImportedSuites(selectSuite(local, 'default'), { activeSuiteId: incoming.id, suites: [incoming] });
    expect(merged.suites).toEqual(local.suites);
    expect(merged.activeSuiteId).toBe(checkout.id);
  });

  it('schedules runtime-only writes and clears a pending edit when the text is reverted', () => {
    const saved = migrateAutomationStore({ text: 'Original' });
    const id = saved.activeSuiteId;
    const run = { meta: { model: 'm', startedAt: 123 }, results: [] };
    for (const patch of [{ meta: run.meta }, { results: [] }, { history: [run] }]) {
      const updated = updateSuite(saved, id, patch);
      expect(pendingSuiteWrite(updated, saved)).toBe(updated);
      expect(pendingSuiteWrite(updated, updated)).toBeNull();
    }
    const edit = updateSuite(saved, id, { text: 'Typing' });
    expect(pendingSuiteWrite(edit, saved)).toBe(edit);
    expect(pendingSuiteWrite(updateSuite(edit, id, { text: 'Original' }), saved)).toBeNull();
  });

  it('mergeExternalStoreUpdate preserves pending debounced edits in the active suite', () => {
    const base = migrateAutomationStore({ text: 'Original case', startUrl: 'https://a.test' });
    const activeId = base.activeSuiteId;
    const edited = updateSuite(base, activeId, { text: 'Unsaved user typing' });
    const incoming = {
      ...base,
      suites: [
        { ...base.suites[0], text: 'External stale text' },
        { ...base.suites[0], id: 'suite-new', name: 'Imported', text: 'New suite case' },
      ],
      activeSuiteId: 'suite-new',
    };

    const merged = mergeExternalStoreUpdate(edited, incoming, { hasPendingEdit: true, running: false });
    expect(merged.activeSuiteId).toBe(activeId);
    expect(getActiveSuite(merged).text).toBe('Unsaved user typing');
    expect(merged.suites.some((s) => s.id === 'suite-new')).toBe(true);
  });
});

describe('pre-case reset modes (clear-site-data and setup-once)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function stubChrome(sentCommands: Array<{ method: string; params: any }> = []) {
    const updateListeners = new Set<(id: number, info: { status?: string }) => void>();
    const fireComplete = (id: number) => {
      setTimeout(() => {
        for (const l of updateListeners) l(id, { status: 'complete' });
      }, 0);
    };
    vi.stubGlobal('chrome', {
      debugger: {
        onEvent: { addListener: () => {} },
        onDetach: { addListener: () => {} },
        attach: async () => {},
        detach: async () => {},
        sendCommand: async (_t: any, method: string, params?: any) => {
          sentCommands.push({ method, params });
          return {};
        },
      },
      tabs: {
        onCreated: { addListener: () => {} },
        onActivated: { addListener: () => {} },
        onRemoved: { addListener: () => {} },
        onUpdated: {
          addListener: (l: (id: number, info: { status?: string }) => void) => updateListeners.add(l),
          removeListener: (l: (id: number, info: { status?: string }) => void) => updateListeners.delete(l),
        },
        query: async () => [],
        get: async () => ({ id: 7, url: 'https://app.example/dashboard', title: 'App', status: 'complete' }),
        update: async (id: number) => {
          fireComplete(id);
        },
        reload: async (id: number) => {
          fireComplete(id);
        },
      },
      webRequest: {
        onResponseStarted: { addListener: () => {}, removeListener: () => {} },
      },
    });
  }

  it('clearOriginData sends CDP Storage.clearDataForOrigin for http(s) origins only', async () => {
    const cmds: Array<{ method: string; params: any }> = [];
    stubChrome(cmds);
    const { clearOriginData } = await import('../../src/lib/agent/batch');

    expect(await clearOriginData(7, 'https://shop.example:8443/cart?a=1')).toBe(true);
    const call = cmds.find((c) => c.method === 'Storage.clearDataForOrigin');
    expect(call?.params.origin).toBe('https://shop.example:8443');
    expect(call?.params.storageTypes).toContain('cookies');
    expect(call?.params.storageTypes).toContain('local_storage');

    // Schemeless URLs normalize to https:// just like navigate/siteRefusal.
    expect(await clearOriginData(7, 'shop.example/cart')).toBe(true);
    expect(cmds.at(-1)?.params.origin).toBe('https://shop.example');

    expect(await clearOriginData(7, 'chrome://settings')).toBe(false);
    expect(await clearOriginData(7, undefined)).toBe(false);
  });

  it('refuses clear-site-data when current tab is outside SitePolicy', async () => {
    stubChrome();
    const cleared: string[] = [];
    const { parseSitePatterns } = await import('../../src/lib/agent/sites');
    const { runBatch } = await import('../../src/lib/agent/batch');
    const results = await runBatch({
      cases: [{ id: 'c1', title: 'Case 1', text: 'Case 1' }],
      provider: { id: 'p', name: 'Mock', kind: 'openai', baseUrl: 'http://mock/v1', model: 'm' },
      tabId: 7,
      folders: () => [],
      attachPage: false,
      sites: { allow: parseSitePatterns('allowed.example'), block: [] },
      resetMode: 'clear-site-data',
      clearSiteData: async (origin) => {
        cleared.push(origin);
      },
      signal: new AbortController().signal,
      onUpdate: () => {},
    });
    expect(cleared).toEqual([]);
    expect(results[0].status).toBe('error');
  });

  it('runBatch clear-site-data clears origin before each case', async () => {
    stubChrome();
    const { BrowserController } = await import('../../src/lib/browser/actions');
    const events: string[] = [];
    vi.spyOn(BrowserController.prototype, 'navigate').mockImplementation(async (url: string) => {
      events.push(`navigate:${url}`);
      return '';
    });
    vi.spyOn(BrowserController.prototype, 'settle').mockResolvedValue(undefined);
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '결과: PASS' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const { runBatch } = await import('../../src/lib/agent/batch');
    const results = await runBatch({
      cases: [
        { id: 'c1', title: 'Case 1', text: 'Case 1' },
        { id: 'c2', title: 'Case 2', text: 'Case 2' },
      ],
      provider: { id: 'p', name: 'Mock', kind: 'openai', baseUrl: 'http://mock/v1', model: 'm' },
      tabId: 7,
      folders: () => [],
      attachPage: false,
      startUrl: 'https://app.example/start',
      resetMode: 'clear-site-data',
      clearSiteData: async (origin) => {
        events.push(`clear:${origin}`);
      },
      signal: new AbortController().signal,
      onUpdate: () => {},
    });

    expect(results.map((r) => r.status)).toEqual(['pass', 'pass']);
    expect(events).toEqual([
      'clear:https://app.example',
      'navigate:https://app.example/start',
      'clear:https://app.example',
      'navigate:https://app.example/start',
    ]);
  });

  it('runBatch setup-once runs setupCase once before all cases and stops if setup fails', async () => {
    stubChrome();
    const prompts: string[] = [];
    const fetchMock = vi.fn(async (_url: any, init: any) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const userMsg = body.messages.find((m: any) => m.role === 'user')?.content ?? '';
      prompts.push(String(userMsg));
      return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Result: PASS' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { runBatch } = await import('../../src/lib/agent/batch');
    const results = await runBatch({
      cases: [
        { id: 'c1', title: 'Case 1', text: 'Check profile' },
        { id: 'c2', title: 'Case 2', text: 'Check billing' },
      ],
      provider: { id: 'p', name: 'Mock', kind: 'openai', baseUrl: 'http://mock/v1', model: 'm' },
      tabId: 7,
      folders: () => [],
      attachPage: false,
      resetMode: 'setup-once',
      setupCase: 'Sign in as admin user',
      signal: new AbortController().signal,
      onUpdate: () => {},
    });

    expect(results.map((r) => r.status)).toEqual(['pass', 'pass']);
    expect(prompts).toHaveLength(3);
    expect(prompts[0]).toContain('Sign in as admin user');
    expect(prompts[1]).toContain('Check profile');
    expect(prompts[2]).toContain('Check billing');

    // Now test setup failure aborts before cases run.
    prompts.length = 0;
    fetchMock.mockImplementationOnce(async () =>
      new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Result: FAIL - wrong password' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await expect(
      runBatch({
        cases: [{ id: 'c1', title: 'Case 1', text: 'Should not run' }],
        provider: { id: 'p', name: 'Mock', kind: 'openai', baseUrl: 'http://mock/v1', model: 'm' },
        tabId: 7,
        folders: () => [],
        attachPage: false,
        resetMode: 'setup-once',
        setupCase: 'Sign in as admin user',
        signal: new AbortController().signal,
        onUpdate: () => {},
      }),
    ).rejects.toThrow(/wrong password/);
  });
});
