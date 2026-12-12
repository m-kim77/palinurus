import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConsoleEntry } from '../../src/lib/browser/console';
import type { NetEntry } from '../../src/lib/browser/network';
import {
  caseRequests,
  deleteSavedRequests,
  idsOverBudget,
  listSavedRequests,
  loadSavedRequests,
  netRunKey,
  NETRUNS_INDEX_KEY,
  saveRequests,
  shouldSaveRequests,
  type SavedRequestsMeta,
} from '../../src/lib/netruns/store';

const mem = new Map<string, unknown>();

beforeEach(() => {
  mem.clear();
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: vi.fn(async (keys?: string | string[]) => {
          const list = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : [...mem.keys()];
          return Object.fromEntries(list.filter((k) => mem.has(k)).map((k) => [k, mem.get(k)]));
        }),
        set: vi.fn(async (items: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(items)) mem.set(k, JSON.parse(JSON.stringify(v)));
        }),
        remove: vi.fn(async (keys: string | string[]) => {
          for (const k of typeof keys === 'string' ? [keys] : keys) mem.delete(k);
        }),
      },
    },
  });
});

const entry = (over: Partial<NetEntry> = {}): NetEntry => ({
  key: 'k',
  requestId: 'r',
  tabId: 1,
  method: 'GET',
  url: 'https://shop.test/api/items',
  resourceType: 'Fetch',
  startedAt: 100,
  requestHeaders: { Cookie: 'session=abc' },
  status: 200,
  responseBody: '{"ok":true}',
  ...over,
});
const line = (over: Partial<ConsoleEntry> = {}): ConsoleEntry => ({ id: 1, tabId: 1, at: 100, level: 'error', source: 'console', text: 'boom', ...over });
const meta = (id: string, savedAt: number, bytes: number): SavedRequestsMeta => ({ id, title: id, savedAt, status: 'fail', requestCount: 1, consoleCount: 0, bytes });

describe('shouldSaveRequests', () => {
  it('saves nothing when off, everything when all, and only cases that did not pass when failed', () => {
    expect(shouldSaveRequests('off', 'fail')).toBe(false);
    expect(shouldSaveRequests('all', 'pass')).toBe(true);
    expect(shouldSaveRequests('failed', 'pass')).toBe(false);
    for (const s of ['fail', 'error', 'unknown'] as const) expect(shouldSaveRequests('failed', s)).toBe(true);
    for (const s of ['stopped', 'skipped', 'pending'] as const) expect(shouldSaveRequests('all', s)).toBe(false);
  });
});

describe('caseRequests', () => {
  it('keeps the requests of the tab made since the case began, without images, fonts, styles, media and scripts', () => {
    const picked = caseRequests(
      [
        entry({ key: 'old', startedAt: 50 }),
        entry({ key: 'other-tab', tabId: 2 }),
        entry({ key: 'img', resourceType: 'Image' }),
        entry({ key: 'js', resourceType: 'Script' }),
        entry({ key: 'doc', resourceType: 'Document' }),
        entry({ key: 'api' }),
      ],
      1,
      100,
    );
    expect(picked.map((e) => e.key)).toEqual(['doc', 'api']);
  });

  it('leaves out resends that wore a saved identity, whose login stays in session storage only', () => {
    const picked = caseRequests([entry({ key: 'api' }), entry({ key: 'as-b', asIdentity: 'B', resentFrom: 'api' })], 1, 100);
    expect(picked.map((e) => e.key)).toEqual(['api']);
  });
});

describe('saved requests', () => {
  it('saves a set, lists it newest first with its size, loads it back and deletes it', async () => {
    const first = await saveRequests({ title: '로그인', status: 'fail', entries: [entry()], console: [line()] }, 1000);
    const second = await saveRequests({ title: '결제', suiteName: '기본 스위트', status: 'error', entries: [entry(), entry({ key: 'k2' })], console: [] }, 2000);

    const list = await listSavedRequests();
    expect(list.map((m) => m.title)).toEqual(['결제', '로그인']);
    expect(list[0]).toMatchObject({ id: second.id, requestCount: 2, consoleCount: 0, suiteName: '기본 스위트', status: 'error' });
    expect(list[1].bytes).toBeGreaterThan(50);

    const loaded = await loadSavedRequests(first.id);
    expect(loaded?.entries[0].url).toBe('https://shop.test/api/items');
    expect(loaded?.console[0].text).toBe('boom');

    await deleteSavedRequests([first.id]);
    expect((await listSavedRequests()).map((m) => m.id)).toEqual([second.id]);
    expect(mem.has(netRunKey(first.id))).toBe(false);
    expect(await loadSavedRequests(first.id)).toBeNull();
  });

  it('applies the mask to every string before it is written', async () => {
    const saved = await saveRequests({ title: 't', status: 'fail', entries: [entry({ postData: 'pw=hunter2', requestHeaders: { 'X-Pw': 'hunter2' } })], console: [line({ text: 'typed hunter2' })], mask: (s) => s.replaceAll('hunter2', '••••') }, 1);
    expect(JSON.stringify(mem.get(netRunKey(saved.id)))).not.toContain('hunter2');
  });

  it('drops the oldest sets when the total goes over the budget', async () => {
    const a = await saveRequests({ title: 'a', status: 'fail', entries: [entry({ responseBody: 'x'.repeat(600) })], console: [] }, 1, 1500);
    const b = await saveRequests({ title: 'b', status: 'fail', entries: [entry({ responseBody: 'x'.repeat(600) })], console: [] }, 2, 1500);
    const c = await saveRequests({ title: 'c', status: 'fail', entries: [entry({ responseBody: 'x'.repeat(600) })], console: [] }, 3, 1500);
    expect((await listSavedRequests()).map((m) => m.id)).toEqual([c.id]);
    expect(mem.has(netRunKey(a.id))).toBe(false);
    expect(mem.has(netRunKey(b.id))).toBe(false);
  });

  it('returns nothing for a broken index or a broken item', async () => {
    mem.set(NETRUNS_INDEX_KEY, 'nope');
    expect(await listSavedRequests()).toEqual([]);
    mem.set(netRunKey('x'), { id: 'x', entries: 'nope' });
    expect(await loadSavedRequests('x')).toBeNull();
  });
});

describe('idsOverBudget', () => {
  it('keeps the newest sets that fit and always keeps the newest one', () => {
    const index = [meta('new', 3, 800), meta('mid', 2, 300), meta('old', 1, 300)];
    expect(idsOverBudget(index, 1200)).toEqual(['old']);
    expect(idsOverBudget(index, 100)).toEqual(['mid', 'old']);
    expect(idsOverBudget(index, 5000)).toEqual([]);
  });
});
