// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { LaneStore } from '../../src/lib/lane';
import type { PanelLanes } from '../../src/sidepanel/lanes';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
  tabs: { onCreated: { addListener: () => {} }, onUpdated: { addListener: () => {}, removeListener: () => {} }, onRemoved: { addListener: () => {}, removeListener: () => {} }, onReplaced: { addListener: () => {}, removeListener: () => {} } },
});
const { SavedInfoLanes } = await import('../../src/sidepanel/components/settings/SavedInfoLanes');

let host: HTMLDivElement;
let root: Root;
const changed = vi.fn();

const render = (store: LaneStore) => {
  const lanes = { store, changed } as unknown as PanelLanes;
  act(() => root.render(<SavedInfoLanes lanes={lanes} />));
};
const rows = () => Array.from(host.querySelectorAll('[data-testid="saved-info-lane"]'));
const toggleOf = (row: Element) => row.querySelector('[data-testid="saved-info-lane-toggle"]') as HTMLButtonElement;

beforeEach(() => {
  setLang('en');
  changed.mockClear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('Settings: saved info per workspace', () => {
  it('shows the empty state when no workspace is open', () => {
    render(new LaneStore());
    expect(rows()).toHaveLength(0);
    expect(host.querySelector('[data-testid="saved-info-lanes-empty"]')).not.toBeNull();
  });

  it('lists the live lanes with their lock state and leaves out delegated runs', () => {
    const store = new LaneStore();
    const a = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' });
    const b = store.open({ kind: 'mcp', session: 's2', client: 'Codex' });
    store.open({ kind: 'delegate', run: 'r1', parent: a.id, client: 'gemma' });
    store.setSavedInfoLocked(b.id, true);
    render(store);

    expect(rows().map((r) => r.getAttribute('data-lane'))).toEqual([a.id, b.id]);
    expect(host.querySelector('[data-testid="saved-info-lanes-empty"]')).toBeNull();
    expect(toggleOf(rows()[0]).dataset.locked).toBe('false');
    expect(toggleOf(rows()[1]).dataset.locked).toBe('true');
    expect(toggleOf(rows()[1]).textContent).toMatch(/Locked/);
  });

  it('toggling a row changes only that lane and tells the panel', async () => {
    const store = new LaneStore();
    const a = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' });
    const b = store.open({ kind: 'mcp', session: 's2', client: 'Codex' });
    const spy = vi.spyOn(store, 'setSavedInfoLocked');
    render(store);

    await act(async () => toggleOf(rows()[0]).click());

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(a.id, true);
    expect(store.savedInfoLocked(a.id)).toBe(true);
    expect(store.savedInfoLocked(b.id)).toBe(false);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(toggleOf(rows()[0]).dataset.locked).toBe('true');
  });
});
