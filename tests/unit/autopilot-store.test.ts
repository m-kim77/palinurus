import { beforeEach, describe, expect, it, vi } from 'vitest';
import { aptitudeKey, APTITUDE_VERSION, type AptitudeStore } from '../../src/lib/aptitude/store';
import { autopilotBlock, autopilotSites, runSitePolicy } from '../../src/lib/autopilot/gate';
import { newRun } from '../../src/lib/autopilot/runner';
import { AUTOPILOT_INDEX_KEY, MAX_RUNS, deleteRun, deleteRunLog, listRuns, loadItemLog, loadRun, saveItemLog, saveRun } from '../../src/lib/autopilot/store';
import { setLang } from '../../src/lib/i18n';
import type { ProviderConfig } from '../../src/lib/providers/types';
import { siteRefusal } from '../../src/lib/agent/sites';

const mem = new Map<string, unknown>();

beforeEach(() => {
  setLang('ko');
  mem.clear();
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: vi.fn(async (key: string) => (mem.has(key) ? { [key]: mem.get(key) } : {})),
        set: vi.fn(async (items: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(items)) mem.set(k, JSON.parse(JSON.stringify(v)));
        }),
        remove: vi.fn(async (keys: string | string[]) => {
          for (const k of [keys].flat()) mem.delete(k);
        }),
      },
    },
  });
});

const make = (id: string, now: number) =>
  newRun({ id, now, model: 'm', goal: `goal ${id}`, doneWhen: 'd', plan: '', items: ['a', 'b'], columns: [], limits: { attempts: 2, steps: 20, failStreak: 5, minutes: 0 }, risky: 'skip', allowedActions: [], sites: [] });

describe('saved runs', () => {
  it('saves a run and lists it with its progress, newest first', async () => {
    await saveRun(make('a', 1));
    const b = make('b', 2);
    await saveRun({ ...b, items: b.items.map((i, n) => (n === 0 ? { ...i, status: 'done' as const } : i)) });
    const list = await listRuns();
    expect(list.map((m) => m.id)).toEqual(['b', 'a']);
    expect(list[0]).toMatchObject({ goal: 'goal b', total: 2, finished: 1 });
    expect((await loadRun('a'))?.items).toHaveLength(2);
    expect(await loadRun('nope')).toBeNull();
  });

  it('returns a run that was running when the panel closed as paused, its item waiting again', async () => {
    const r = make('a', 1);
    await saveRun({ ...r, state: 'running', items: r.items.map((i, n) => (n === 0 ? { ...i, status: 'running' as const } : i)) });
    const back = await loadRun('a');
    expect(back?.state).toBe('paused');
    expect(back?.items[0].status).toBe('waiting');
  });

  it('keeps the newest runs and removes the oldest with its work log', async () => {
    const old = make('old', 1);
    await saveRun({ ...old, items: old.items.map((i) => ({ ...i, logged: true })) });
    await saveItemLog('old', 0, { steps: ['click'] });
    for (let i = 0; i < MAX_RUNS; i++) await saveRun(make(`n${i}`, 10 + i));
    expect((await listRuns()).map((m) => m.id)).not.toContain('old');
    expect(await loadRun('old')).toBeNull();
    expect(await loadItemLog('old', 0)).toBeNull();
  });

  it('deletes only the work log, leaving the result table', async () => {
    const r = make('a', 1);
    await saveRun({ ...r, items: r.items.map((i) => ({ ...i, logged: true })) });
    await saveItemLog('a', 0, { steps: ['click [1]'], screenshot: 'data:image/png;base64,AAAA' });
    const after = await deleteRunLog('a');
    expect(await loadItemLog('a', 0)).toBeNull();
    expect(after?.items.every((i) => !i.logged)).toBe(true);
    expect((await loadRun('a'))?.items).toHaveLength(2);
  });

  it('removes a work log even when the table lost track of it', async () => {
    await saveRun(make('a', 1));
    await saveItemLog('a', 1, { steps: ['x'] });
    await deleteRun('a');
    expect([...mem.keys()].filter((k) => k.startsWith('autopilotLog:'))).toEqual([]);
  });

  it('deletes everything of a run', async () => {
    const r = make('a', 1);
    await saveRun({ ...r, items: r.items.map((i) => ({ ...i, logged: true })) });
    await saveItemLog('a', 1, { steps: [] });
    await deleteRun('a');
    expect(await loadRun('a')).toBeNull();
    expect(await loadItemLog('a', 1)).toBeNull();
    expect(await listRuns()).toEqual([]);
    expect(mem.get(AUTOPILOT_INDEX_KEY)).toEqual([]);
  });
});

describe('autopilotBlock', () => {
  const provider: ProviderConfig = { id: 'p', name: 'L', kind: 'ollama', baseUrl: 'http://localhost:11434', model: 'qwen3:8b' };
  const store = (verdict: 'autopilot' | 'chat'): AptitudeStore => ({ [aptitudeKey(provider)]: { key: aptitudeKey(provider), version: APTITUDE_VERSION, model: provider.model, at: 1, verdict, tasks: [] } });

  it('lets a model through only when its aptitude result says autopilot', () => {
    expect(autopilotBlock(store('autopilot'), provider)).toBeUndefined();
    expect(autopilotBlock(store('chat'), provider)).toContain('채팅만 권장');
    expect(autopilotBlock({}, provider)).toContain('적성 테스트');
    expect(autopilotBlock(store('autopilot'), { ...provider, model: 'other' })).toContain('적성 테스트');
    expect(autopilotBlock(store('autopilot'), undefined)).toBeTruthy();
  });
});

describe('autopilotSites', () => {
  it('uses the site limit of the settings when it lists allowed sites', () => {
    const s = autopilotSites({ enabled: true, allow: 'shop.test', block: '' }, 'https://other.test/', ['https://third.test/1']);
    expect(s?.hosts).toEqual(['shop.test']);
    expect(siteRefusal('https://other.test/', s!.policy)).toBeTruthy();
  });

  it('without one, limits the run to the site of the tab and the sites named in the items', () => {
    const s = autopilotSites(undefined, 'http://127.0.0.1:4000/start', ['https://shop.test/p/1', 'no address', 'https://shop.test/p/2']);
    expect(s?.hosts).toEqual(['127.0.0.1:4000', 'shop.test']);
    expect(siteRefusal('http://127.0.0.1:4000/x', s!.policy)).toBeUndefined();
    expect(siteRefusal('https://shop.test/p/9', s!.policy)).toBeUndefined();
    expect(siteRefusal('https://evil.test/', s!.policy)).toBeTruthy();
  });

  it('keeps the blocked sites of the settings on top of the derived ones', () => {
    const s = autopilotSites({ enabled: true, allow: '', block: 'shop.test' }, 'https://a.test/', ['https://shop.test/1']);
    expect(siteRefusal('https://shop.test/1', s!.policy)).toBeTruthy();
    expect(siteRefusal('https://a.test/', s!.policy)).toBeUndefined();
  });

  it('never reads a wildcard out of an item address', () => {
    const s = autopilotSites(undefined, 'https://shop.test/', ['https://*/x', 'https://*.evil.test/y', 'https://shop.test/1']);
    expect(s?.hosts).toEqual(['shop.test']);
    expect(siteRefusal('https://evil.test/', s!.policy)).toBeTruthy();
    expect(siteRefusal('https://a.evil.test/', s!.policy)).toBeTruthy();
  });

  it('names the sites beyond the one of the tab, for the user to allow', () => {
    expect(autopilotSites(undefined, 'https://shop.test/', ['https://shop.test/1', 'https://other.test/2'])?.extra).toEqual(['other.test']);
    expect(autopilotSites({ enabled: true, allow: 'a.test', block: '' }, 'https://shop.test/', ['https://other.test/2'])?.extra).toEqual([]);
  });

  it('builds the policy of a saved run from the sites confirmed when it started', () => {
    const policy = runSitePolicy(['shop.test'], { enabled: true, allow: 'bank.test', block: 'ads.test' });
    expect(siteRefusal('https://bank.test/', policy!)).toBeTruthy();
    expect(siteRefusal('https://shop.test/1', policy!)).toBeUndefined();
    expect(siteRefusal('https://ads.test/', policy!)).toBeTruthy();
    expect(runSitePolicy([], undefined)).toBeUndefined();
  });

  it('has no answer when no site can be named: the run may not start', () => {
    expect(autopilotSites(undefined, 'chrome://newtab/', ['no address'])).toBeUndefined();
  });
});
