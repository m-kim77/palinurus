// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionRef } from '../../src/sidepanel/sessions/ui-state';
import type { SessionUiStateControls } from '../../src/sidepanel/sessions/useSessionUiState';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let data: Record<string, unknown> = {};
const set = vi.fn(async (items: Record<string, unknown>) => {
  data = { ...data, ...structuredClone(items) };
});
vi.stubGlobal('chrome', {
  storage: {
    session: {
      get: async (key: string) => structuredClone(key in data ? { [key]: data[key] } : {}),
      set,
      remove: async (key: string) => {
        data = Object.fromEntries(Object.entries(data).filter(([k]) => k !== key));
      },
    },
  },
});

const { useSessionUiState } = await import('../../src/sidepanel/sessions/useSessionUiState');
const { saveUiState, dropUiState } = await import('../../src/sidepanel/sessions/ui-state');

const cliA: SessionRef = { kind: 'cli', sessionId: 'a' };
const cliB: SessionRef = { kind: 'cli', sessionId: 'b' };

let root: Root;
let host: HTMLElement;
let current: SessionUiStateControls;

function Probe({ session }: { session: SessionRef | null }) {
  current = useSessionUiState(session);
  return null;
}

const settle = () => act(async () => { await Promise.resolve(); });
const render = (session: SessionRef | null) => act(() => root.render(<Probe session={session} />));
const mount = async (session: SessionRef | null) => { render(session); await settle(); };

beforeEach(() => {
  vi.useFakeTimers();
  data = {};
  set.mockClear();
  host = document.createElement('div');
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
});

describe('useSessionUiState', () => {
  it('is not ready until the saved state is back, then shows it', async () => {
    await saveUiState(cliA, { draft: 'kept', view: 'raw' });
    await mount(cliA);
    await settle();
    expect(current.ready).toBe(true);
    expect(current.draft).toBe('kept');
    expect(current.view).toBe('raw');
  });

  it('starts from the default when nothing is saved', async () => {
    await mount(cliA);
    await settle();
    expect(current).toMatchObject({ ready: true, draft: '', view: 'chat' });
  });

  it('saves a change after a short delay, as one write for several changes', async () => {
    await mount(cliA);
    await settle();
    act(() => current.setDraft('h'));
    act(() => current.setDraft('he'));
    act(() => current.setView('raw'));
    expect(set).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(set).toHaveBeenCalledTimes(1);
    expect(data['ui:cli:a']).toEqual({ version: 1, draft: 'he', view: 'raw' });
    expect(current).toMatchObject({ draft: 'he', view: 'raw' });
  });

  it('writes a waiting change when the panel goes away', async () => {
    await mount(cliA);
    await settle();
    act(() => current.setDraft('unsent'));
    await act(async () => root.unmount());
    await vi.advanceTimersByTimeAsync(0);
    expect(data['ui:cli:a']).toEqual({ version: 1, draft: 'unsent', view: 'chat' });
    root = createRoot(host);
  });

  it('does not bring an entry back when the session is dropped and then the panel goes away', async () => {
    await saveUiState(cliA, { draft: 'old', view: 'raw' });
    await mount(cliA);
    act(() => current.setDraft('typed just before the end'));
    await act(async () => { await dropUiState(cliA); });
    await act(async () => root.unmount());
    await vi.advanceTimersByTimeAsync(1000);
    expect(data['ui:cli:a']).toBeUndefined();
    root = createRoot(host);
  });

  it('discard cancels the waiting write, removes the entry and ignores later changes', async () => {
    await saveUiState(cliA, { draft: 'old', view: 'raw' });
    set.mockClear();
    await mount(cliA);
    act(() => current.setDraft('typed'));
    await act(async () => { await current.discard(); });
    act(() => current.setDraft('after the end'));
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    await act(async () => root.unmount());
    await vi.advanceTimersByTimeAsync(0);
    expect(data['ui:cli:a']).toBeUndefined();
    expect(set).not.toHaveBeenCalled();
    root = createRoot(host);
  });

  it('dropping one session leaves the waiting write of another alone', async () => {
    await mount(cliA);
    act(() => current.setDraft('mine'));
    await act(async () => { await dropUiState(cliB); });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(data['ui:cli:a']).toEqual({ version: 1, draft: 'mine', view: 'chat' });
  });

  it('ignores changes made before it is ready', async () => {
    await saveUiState(cliA, { draft: 'kept', view: 'chat' });
    render(cliA);
    act(() => current.setDraft('too early'));
    await settle();
    expect(current.draft).toBe('kept');
  });

  it('keeps two sessions apart when the ref changes, and flushes the first one', async () => {
    await saveUiState(cliB, { draft: 'bee', view: 'raw' });
    await mount(cliA);
    await settle();
    act(() => current.setDraft('aye'));
    render(cliB);
    expect(current.ready).toBe(false);
    expect(current.draft).toBe('');
    await settle();
    expect(current).toMatchObject({ ready: true, draft: 'bee', view: 'raw' });
    expect(data['ui:cli:a']).toEqual({ version: 1, draft: 'aye', view: 'chat' });
  });

  it('is never ready without a session', async () => {
    await mount(null);
    await settle();
    expect(current.ready).toBe(false);
  });
});
