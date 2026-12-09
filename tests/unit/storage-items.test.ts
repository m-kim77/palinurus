import { describe, expect, it } from 'vitest';
import { deleteRuns, migrateAutomationStore, stripRunScreenshots, type AutomationStore } from '../../src/lib/agent/suites';
import { formatStorageSize, runStorageItems } from '../../src/lib/storage-items';

const result = (id: string, status: 'pass' | 'fail', screenshot?: string) => ({ id, title: id, text: id, status, verdict: '', answer: '', steps: 1, secs: 1, tools: [], toolErrors: [], netErrors: [], jsErrors: [], ...(screenshot ? { screenshot } : {}) });
const shot = `data:image/jpeg;base64,${'A'.repeat(4000)}`;

function store(): AutomationStore {
  const base = migrateAutomationStore(undefined);
  const runNew = { meta: { model: 'm', startedAt: 2000 }, results: [result('case-1', 'pass'), result('case-2', 'fail', shot)] };
  const runOld = { meta: { model: 'm', startedAt: 1000 }, results: [result('case-1', 'fail', shot), result('case-2', 'fail', shot)] };
  return { ...base, suites: [{ ...base.suites[0], name: '쇼핑몰', results: runNew.results, meta: runNew.meta, history: [runNew, runOld] }] };
}

describe('runStorageItems', () => {
  it('lists every finished run, and its screenshots as an item of their own', () => {
    const s = store();
    const items = runStorageItems(s);
    expect(items.map((i) => [i.kind, i.at])).toEqual([
      ['run', 2000],
      ['shots', 2000],
      ['run', 1000],
      ['shots', 1000],
    ]);
    const [run, shots] = items;
    expect(run.label).toContain('쇼핑몰');
    expect(run.label).toContain('1/2');
    expect(shots.label).toContain('1');
    expect(shots.bytes).toBeGreaterThanOrEqual(4000);
    expect(run.bytes).toBeGreaterThan(shots.bytes);
    expect(run.ref).toEqual({ suiteId: s.suites[0].id, startedAt: 2000 });
  });

  it('has no screenshot item for a run without any', () => {
    const s = store();
    const noShots = stripRunScreenshots(s, [{ suiteId: s.suites[0].id, startedAt: 2000 }]);
    expect(runStorageItems(noShots).map((i) => [i.kind, i.at])).toEqual([
      ['run', 2000],
      ['run', 1000],
      ['shots', 1000],
    ]);
  });
});

describe('deleteRuns', () => {
  it('removes the run from the history, and the results on screen when they are that run', () => {
    const s = store();
    const id = s.suites[0].id;
    const withoutOld = deleteRuns(s, [{ suiteId: id, startedAt: 1000 }]);
    expect(withoutOld.suites[0].history?.map((h) => h.meta.startedAt)).toEqual([2000]);
    expect(withoutOld.suites[0].results).toHaveLength(2);

    const withoutNew = deleteRuns(s, [{ suiteId: id, startedAt: 2000 }]);
    expect(withoutNew.suites[0].history?.map((h) => h.meta.startedAt)).toEqual([1000]);
    expect(withoutNew.suites[0].results).toBeUndefined();
    expect(withoutNew.suites[0].meta).toBeUndefined();
    // The original store is untouched.
    expect(s.suites[0].history).toHaveLength(2);
  });

  it('leaves a suite alone when none of its runs is named', () => {
    const s = store();
    expect(deleteRuns(s, [{ suiteId: 'other', startedAt: 1000 }]).suites[0]).toBe(s.suites[0]);
  });
});

describe('stripRunScreenshots', () => {
  it('drops the screenshots of the named run only, also from the results on screen', () => {
    const s = store();
    const id = s.suites[0].id;
    const out = stripRunScreenshots(s, [{ suiteId: id, startedAt: 2000 }]);
    expect(out.suites[0].history?.[0].results.some((r) => r.screenshot)).toBe(false);
    expect(out.suites[0].results?.some((r) => r.screenshot)).toBe(false);
    expect(out.suites[0].history?.[1].results.every((r) => r.screenshot)).toBe(true);
    expect(out.suites[0].history?.[0].results[1].status).toBe('fail');
  });
});

describe('formatStorageSize', () => {
  it('writes bytes in the unit that reads best', () => {
    expect(formatStorageSize(0)).toBe('0 B');
    expect(formatStorageSize(900)).toBe('900 B');
    expect(formatStorageSize(15_360)).toBe('15 KB');
    expect(formatStorageSize(3_670_016)).toBe('3.5 MB');
  });
});
