import { beforeEach, describe, expect, it, vi } from 'vitest';
import { APTITUDE_KEY, APTITUDE_VERSION, aptitudeKey, isAutopilotCapable, loadAptitude, saveAptitude, type AptitudeRecord } from '../../src/lib/aptitude/store';
import type { ProviderConfig } from '../../src/lib/providers/types';

const mem = new Map<string, unknown>();

beforeEach(() => {
  mem.clear();
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: vi.fn(async (key: string) => (mem.has(key) ? { [key]: mem.get(key) } : {})),
        set: vi.fn(async (items: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(items)) mem.set(k, JSON.parse(JSON.stringify(v)));
        }),
      },
    },
  });
});

const provider = (over: Partial<ProviderConfig> = {}): ProviderConfig => ({ id: 'p1', name: 'Local', kind: 'ollama', baseUrl: 'http://localhost:11434/', model: 'Qwen3:8b', ...over });
const record = (over: Partial<AptitudeRecord> = {}): AptitudeRecord => ({ key: aptitudeKey(provider()), version: APTITUDE_VERSION, model: 'Qwen3:8b', at: 1000, verdict: 'autopilot', tasks: [{ id: 'click', kind: 'capability', title: '클릭', pass: true, why: '-', ms: 1200, steps: 1, reason: 'answer' }], ...over });

describe('aptitudeKey', () => {
  it('is the same for the same server and model, however they were typed', () => {
    expect(aptitudeKey(provider())).toBe(aptitudeKey(provider({ id: 'other', name: 'Renamed', baseUrl: 'HTTP://LOCALHOST:11434', model: 'qwen3:8b' })));
  });

  it('differs for another model or another server', () => {
    expect(aptitudeKey(provider())).not.toBe(aptitudeKey(provider({ model: 'qwen3:14b' })));
    expect(aptitudeKey(provider())).not.toBe(aptitudeKey(provider({ baseUrl: 'http://localhost:1234/v1' })));
  });
});

describe('saved results', () => {
  it('keeps one result per model, the newest', async () => {
    await saveAptitude(record({ verdict: 'chat' }));
    await saveAptitude(record({ at: 2000 }));
    await saveAptitude(record({ key: aptitudeKey(provider({ model: 'other' })), model: 'other', verdict: 'chat' }));
    const all = await loadAptitude();
    expect(Object.keys(all)).toHaveLength(2);
    expect(all[aptitudeKey(provider())]).toMatchObject({ at: 2000, verdict: 'autopilot' });
  });

  it('reads nothing from a broken store, and drops broken entries', async () => {
    mem.set(APTITUDE_KEY, 'nope');
    expect(await loadAptitude()).toEqual({});
    mem.set(APTITUDE_KEY, { a: { key: 'a', verdict: 'godmode', tasks: [] }, b: record({ key: 'b' }) });
    expect(Object.keys(await loadAptitude())).toEqual(['b']);
  });

  it('drops results of an older test: its verdict was reached by other rules', async () => {
    mem.set(APTITUDE_KEY, { old: record({ key: 'old', version: APTITUDE_VERSION - 1 }), bad: { ...record({ key: 'bad' }), tasks: ['x'] }, now: record({ key: 'now' }) });
    expect(Object.keys(await loadAptitude())).toEqual(['now']);
  });
});

describe('isAutopilotCapable', () => {
  it('is true only for a model whose saved result says autopilot', async () => {
    await saveAptitude(record());
    const all = await loadAptitude();
    expect(isAutopilotCapable(all, provider())).toBe(true);
    expect(isAutopilotCapable(all, provider({ model: 'never-tested' }))).toBe(false);
    expect(isAutopilotCapable({ [aptitudeKey(provider())]: record({ verdict: 'chat' }) }, provider())).toBe(false);
    expect(isAutopilotCapable(all, undefined)).toBe(false);
  });
});
