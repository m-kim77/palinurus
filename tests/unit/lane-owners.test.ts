import { describe, expect, it } from 'vitest';
import { LaneStore } from '../../src/lib/lane';
import type { LaneId } from '../../src/lib/lane';

function setup() {
  const store = new LaneStore();
  const a = store.open({ kind: 'mcp', session: 'a', client: 'Claude Code' }).id;
  const b = store.open({ kind: 'mcp', session: 'b', client: 'Codex' }).id;
  return { store, a, b };
}

describe('claiming tabs', () => {
  it('gives a free tab to the claimer at version 1', () => {
    const { store, a } = setup();

    const claim = store.claim(a, 10);

    expect(claim).toEqual({ ok: true, version: 1, changed: true });
    expect(store.ownerOf(10)).toBe(a);
  });

  it('refuses a tab another lane owns and leaves the owner alone', () => {
    const { store, a, b } = setup();
    store.claim(a, 10);

    const claim = store.claim(b, 10);

    expect(claim).toEqual({ ok: false, reason: 'owned', owner: a });
    expect(store.ownerOf(10)).toBe(a);
    expect(store.versionOf(10)).toBe(1);
  });

  it('lets the owner claim again without a new version', () => {
    const { store, a } = setup();
    store.claim(a, 10);

    const again = store.claim(a, 10);

    expect(again).toEqual({ ok: true, version: 1, changed: false });
  });

  it('gives the tab to the first of two concurrent claims', async () => {
    const { store, a, b } = setup();
    const attempt = async (lane: LaneId) => {
      await Promise.resolve();
      return store.claim(lane, 10);
    };

    const [first, second] = await Promise.all([attempt(a), attempt(b)]);

    expect(first.ok).toBe(true);
    expect(second).toEqual({ ok: false, reason: 'owned', owner: a });
    expect(store.tabsOf(a)).toEqual([10]);
    expect(store.tabsOf(b)).toEqual([]);
  });

  it('keeps a tab claimable again after release, with a newer version', () => {
    const { store, a, b } = setup();
    store.claim(a, 10);

    const released = store.release(a, 10);
    const claim = store.claim(b, 10);

    expect(released).toBe(true);
    expect(claim).toEqual({ ok: true, version: 3, changed: true });
  });

  it('makes a lane wait for a tab when it releases its last one', () => {
    const { store, a } = setup();
    store.claim(a, 10);

    store.release(a, 10);

    expect(store.get(a)?.awaitingTab).toBe(true);
  });

  it('does not make a lane wait when it releases a tab and keeps another', () => {
    const { store, a } = setup();
    store.claim(a, 10);
    store.claim(a, 11);

    store.release(a, 10);

    expect(store.get(a)?.awaitingTab).toBe(false);
  });

  it('does not make a lane wait when someone else’s release changed nothing', () => {
    const { store, a, b } = setup();
    store.claim(a, 10);

    store.release(b, 10);

    expect(store.get(b)?.awaitingTab).toBe(false);
    expect(store.get(a)?.awaitingTab).toBe(false);
  });

  it('lets only the owner release a tab', () => {
    const { store, a, b } = setup();
    store.claim(a, 10);

    const released = store.release(b, 10);

    expect(released).toBe(false);
    expect(store.ownerOf(10)).toBe(a);
  });
});

describe('moving tabs', () => {
  it('bumps the version and reports the previous owner', () => {
    const { store, a, b } = setup();
    store.claim(a, 10);

    const moved = store.move(10, b);

    expect(moved).toMatchObject({ ok: true, changed: true, from: a, version: 2 });
    expect(store.ownerOf(10)).toBe(b);
    expect(store.tabsOf(a)).toEqual([]);
  });

  it('takes an unowned tab without naming a previous owner', () => {
    const { store, b } = setup();

    const moved = store.move(10, b);

    expect(moved).toEqual({ ok: true, changed: true, version: 1, lastTabGone: false });
  });

  it('changes nothing and names no previous owner when the tab is already the target’s', () => {
    const { store, b } = setup();
    store.claim(b, 10);

    const moved = store.move(10, b);

    expect(moved).toEqual({ ok: true, changed: false, version: 1, lastTabGone: false });
    expect(moved).not.toHaveProperty('from');
    expect(store.versionOf(10)).toBe(1);
  });

  it('reports when the previous owner lost its last tab and marks it waiting for one', () => {
    const { store, a, b } = setup();
    store.claim(a, 10);

    const moved = store.move(10, b);

    expect(moved).toMatchObject({ ok: true, lastTabGone: true });
    expect(store.get(a)?.awaitingTab).toBe(true);
  });

  it('does not report a last tab gone while the previous owner has others', () => {
    const { store, a, b } = setup();
    store.claim(a, 10);
    store.claim(a, 11);

    const moved = store.move(10, b);

    expect(moved).toMatchObject({ ok: true, lastTabGone: false });
    expect(store.get(a)?.awaitingTab).toBe(false);
  });

  it('refuses to move a tab to a lane that has ended', () => {
    const { store, a, b } = setup();
    store.claim(a, 10);
    store.end(b);

    const moved = store.move(10, b);

    expect(moved).toEqual({ ok: false, reason: 'no-lane' });
    expect(store.ownerOf(10)).toBe(a);
  });

  it('gives a stale version no way back: the old owner getting the tab again has a newer version', () => {
    const { store, a, b } = setup();
    store.claim(a, 10);
    const before = store.versionOf(10);
    store.move(10, b);
    store.move(10, a);

    expect(store.versionOf(10)).toBeGreaterThan(before);
    expect(store.versionOf(10)).toBe(3);
  });
});

describe('ownership versions', () => {
  it('only grow: a closed tab id that comes back gets a newer version than it ever had', () => {
    const { store, a } = setup();
    store.claim(a, 10);
    store.release(a, 10);
    store.claim(a, 10);
    const last = store.versionOf(10);
    store.tabClosed(10);

    const claim = store.claim(a, 10);

    expect(claim.ok && claim.version).toBeGreaterThan(last);
    expect(store.versionOf(10)).toBeGreaterThan(last);
  });

  it('never repeat across tabs, so an old approval for one tab cannot match another tab’s version', () => {
    const { store, a, b } = setup();

    const first = store.claim(a, 10);
    const second = store.claim(b, 11);
    const moved = store.move(10, b);

    const versions = [first, second, moved].map((r) => (r.ok ? r.version : 0));
    expect(new Set(versions).size).toBe(3);
    expect(versions).toEqual([...versions].sort((x, y) => x - y));
  });

  it('grow when a lane ends and releases its tabs', () => {
    const { store, a, b } = setup();
    store.claim(a, 10);
    const before = store.versionOf(10);
    store.end(a);

    const claim = store.claim(b, 10);

    expect(claim.ok && claim.version).toBeGreaterThan(before + 1);
  });
});

describe('tab aliases', () => {
  it('refuses another lane’s alias: lane A holds T2, and lane B asking for T2 gets nothing', () => {
    const { store, a, b } = setup();
    store.claim(a, 40);
    store.claim(a, 41);
    store.claim(b, 50);

    expect(store.resolve(a, 'T2')).toBe(41);
    expect(store.resolve(b, 'T2')).toBeUndefined();
    expect(store.aliasOf(b, 41)).toBeUndefined();
  });

  it('numbers a lane’s tabs T1, T2 in the order it got them', () => {
    const { store, a } = setup();
    store.claim(a, 40);
    store.claim(a, 30);

    expect(store.aliasOf(a, 40)).toBe('T1');
    expect(store.aliasOf(a, 30)).toBe('T2');
    expect(store.tabsOf(a)).toEqual([40, 30]);
  });

  it('resolves an alias inside its own lane', () => {
    const { store, a } = setup();
    store.claim(a, 40);

    expect(store.resolve(a, 'T1')).toBe(40);
  });

  it('does not resolve one lane’s alias in another lane', () => {
    const { store, a, b } = setup();
    store.claim(a, 40);
    store.claim(b, 50);

    expect(store.resolve(b, 'T1')).toBe(50);
    expect(store.resolve(b, 'T2')).toBeUndefined();
    expect(store.aliasOf(b, 40)).toBeUndefined();
  });

  it('stops resolving an alias once the tab belongs to another lane', () => {
    const { store, a, b } = setup();
    store.claim(a, 40);
    store.move(40, b);

    expect(store.resolve(a, 'T1')).toBeUndefined();
    expect(store.resolve(b, 'T1')).toBe(40);
  });

  it('never reuses a number after a tab is closed', () => {
    const { store, a } = setup();
    store.claim(a, 40);
    store.tabClosed(40);

    store.claim(a, 41);

    expect(store.aliasOf(a, 41)).toBe('T2');
    expect(store.resolve(a, 'T1')).toBeUndefined();
  });

  it('gives a tab that comes back to a lane its old number', () => {
    const { store, a, b } = setup();
    store.claim(a, 40);
    store.claim(a, 41);
    store.move(40, b);

    store.move(40, a);

    expect(store.aliasOf(a, 40)).toBe('T1');
  });

  it('rejects text that is not an alias', () => {
    const { store, a } = setup();
    store.claim(a, 40);

    expect(['', 'T0', 'T', 'T1x', '1', 'tab1'].map((t) => store.resolve(a, t))).toEqual(Array(6).fill(undefined));
    expect(store.resolve(a, 't1')).toBe(40);
  });
});

describe('tab closed and replaced', () => {
  it('removes a closed tab from its owner', () => {
    const { store, a } = setup();
    store.claim(a, 10);
    store.claim(a, 11);

    const gone = store.tabClosed(10);

    expect(gone).toEqual({ owner: a, lastTabGone: false });
    expect(store.tabsOf(a)).toEqual([11]);
    expect(store.ownerOf(10)).toBeUndefined();
  });

  it('ignores a closed tab nobody owned', () => {
    const { store } = setup();

    const gone = store.tabClosed(99);

    expect(gone).toEqual({ lastTabGone: false });
  });

  it('reports the last tab gone and makes the lane wait without switching to another tab', () => {
    const { store, a, b } = setup();
    store.claim(a, 10);
    store.claim(b, 20);

    const gone = store.tabClosed(10);

    expect(gone).toEqual({ owner: a, lastTabGone: true });
    expect(store.get(a)?.awaitingTab).toBe(true);
    expect(store.tabsOf(a)).toEqual([]);
  });

  it('stops waiting once the lane gets a tab again', () => {
    const { store, a } = setup();
    store.claim(a, 10);
    store.tabClosed(10);

    store.claim(a, 12);

    expect(store.get(a)?.awaitingTab).toBe(false);
  });

  it('hands a replaced tab to the same owner under the same alias and a newer version', () => {
    const { store, a } = setup();
    store.claim(a, 10);
    store.claim(a, 11);
    const before = store.versionOf(10);

    const replaced = store.tabReplaced(10, 90);

    expect(replaced).toMatchObject({ owner: a, replaced: true, lastTabGone: false, previousVersion: before });
    expect(store.ownerOf(10)).toBeUndefined();
    expect(store.ownerOf(90)).toBe(a);
    expect(store.aliasOf(a, 90)).toBe('T1');
    expect(store.resolve(a, 'T1')).toBe(90);
    expect(store.versionOf(90)).toBeGreaterThan(before);
  });

  it('keeps the owner’s last tab when it is replaced', () => {
    const { store, a } = setup();
    store.claim(a, 10);

    store.tabReplaced(10, 90);

    expect(store.tabsOf(a)).toEqual([90]);
    expect(store.get(a)?.awaitingTab).toBe(false);
  });

  it('treats a replacement that another lane already owns as a close', () => {
    const { store, a, b } = setup();
    store.claim(a, 10);
    store.claim(b, 90);

    const replaced = store.tabReplaced(10, 90);

    expect(replaced).toEqual({ owner: a, replaced: false, lastTabGone: true });
    expect(store.ownerOf(90)).toBe(b);
  });

  it('ignores the replacement of a tab nobody owned', () => {
    const { store } = setup();

    const replaced = store.tabReplaced(10, 90);

    expect(replaced).toEqual({ replaced: false, lastTabGone: false });
    expect(store.ownerOf(90)).toBeUndefined();
  });
});
