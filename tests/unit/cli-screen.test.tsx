// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, type Settings } from '../../src/lib/settings-store';
import { withThinking } from '../../src/sidepanel/sessions/ChatComposerParts';
import { RESTORED_TAB_ID } from '../../src/sidepanel/sessions/cli-tabs';
import { useCliScreen, type CliScreen, type CliScreenArgs } from '../../src/sidepanel/sessions/useCliScreen';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;
let latest: CliScreen;

function Probe(args: CliScreenArgs) {
  latest = useCliScreen(args);
  return null;
}
const mount = (args: CliScreenArgs) => act(() => root.render(<Probe {...args} />));

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('useCliScreen (G1)', () => {
  it('embedded: opening shows the terminal in the Chat tab, and hiding leaves it', () => {
    const showTop = vi.fn();
    mount({ embedded: true, showTop, selectSession: vi.fn() });
    expect(latest.shown).toBe(false);
    act(() => latest.open());
    expect(showTop).toHaveBeenCalledWith('chat');
    expect(latest.shown).toBe(true);
    act(() => latest.hide());
    expect(latest.shown).toBe(false);
  });

  it('not embedded: opening goes to the Terminal top tab and nothing shows in the Chat tab', () => {
    const showTop = vi.fn();
    mount({ embedded: false, showTop, selectSession: vi.fn() });
    act(() => latest.open());
    expect(showTop).toHaveBeenCalledWith('terminal');
    expect(latest.shown).toBe(false);
  });

  it('a row tab selects its helper session (the restored ended one has none) and counts a pick', () => {
    const selectSession = vi.fn();
    mount({ embedded: true, showTop: vi.fn(), selectSession });
    const before = latest.selectNonce;
    act(() => latest.openSession('s-one'));
    expect(selectSession).toHaveBeenLastCalledWith('s-one');
    expect(latest.selectNonce).toBe(before + 1);
    expect(latest.shown).toBe(true);
    act(() => latest.openSession(RESTORED_TAB_ID));
    expect(selectSession).toHaveBeenLastCalledWith('');
  });

  it('turned off while shown (the setting or the terminal goes off): nothing is shown', () => {
    mount({ embedded: true, showTop: vi.fn(), selectSession: vi.fn() });
    act(() => latest.open());
    mount({ embedded: false, showTop: vi.fn(), selectSession: vi.fn() });
    expect(latest.shown).toBe(false);
  });
});

describe('withThinking', () => {
  const settings: Settings = {
    ...DEFAULT_SETTINGS,
    providers: [
      { id: 'a', name: 'A', kind: 'openai', baseUrl: 'http://a', model: 'm', think: true },
      { id: 'b', name: 'B', kind: 'openai', baseUrl: 'http://b', model: 'n', thinking: 'low' },
    ],
  };

  it('sets the depth of that connection only, drops its old on/off switch, and leaves the input as it was', () => {
    const next = withThinking(settings, 'a', 'high');
    expect(next.providers[0]).toMatchObject({ id: 'a', thinking: 'high', think: undefined });
    expect(next.providers[1]).toBe(settings.providers[1]);
    expect(settings.providers[0]).toMatchObject({ think: true });
    expect(settings.providers[0].thinking).toBeUndefined();
  });

  it('clears the depth back to the server default', () => {
    expect(withThinking(settings, 'b', undefined).providers[1].thinking).toBeUndefined();
  });
});

describe('useCliScreen: new-session tabs (＋ → a CLI)', () => {
  it('each CLI picked in ＋ opens a tab of its own and shows it; earlier ones stay as they were', () => {
    const showTop = vi.fn();
    mount({ embedded: true, showTop, selectSession: vi.fn() });
    expect(latest.drafts).toEqual([]);
    act(() => latest.startDraft('codex', 'acc-1'));
    const first = latest.drafts[0]!;
    expect(first).toMatchObject({ cli: 'codex', accountId: 'acc-1' });
    expect(latest.shownDraft).toEqual(first);
    expect(latest.shown).toBe(true);
    expect(showTop).toHaveBeenLastCalledWith('chat');
    act(() => latest.startDraft('claude', 'acc-2'));
    expect(latest.drafts.map((d) => d.cli)).toEqual(['codex', 'claude']);
    expect(latest.drafts[0]).toEqual(first);
    expect(latest.shownDraft?.cli).toBe('claude');
    expect(new Set(latest.drafts.map((d) => d.id)).size).toBe(2);
  });

  it('picking a running session keeps every new-session tab, and a tab shows its own draft again', () => {
    mount({ embedded: true, showTop: vi.fn(), selectSession: vi.fn() });
    act(() => latest.startDraft('codex', 'acc-1'));
    act(() => latest.startDraft('claude', 'acc-2'));
    const [codex] = latest.drafts;
    act(() => latest.openSession('s-one'));
    expect(latest.shownDraft).toBeUndefined();
    expect(latest.drafts).toHaveLength(2);
    act(() => latest.hide());
    act(() => latest.showDraft(codex!.id));
    expect(latest.shownDraft).toEqual(codex);
    expect(latest.shown).toBe(true);
  });

  it('closing or starting one new-session tab takes only that one away and starts nothing else', () => {
    const selectSession = vi.fn();
    mount({ embedded: true, showTop: vi.fn(), selectSession });
    act(() => latest.startDraft('codex', 'acc-1'));
    act(() => latest.startDraft('claude', 'acc-2'));
    act(() => latest.startDraft('agy', 'acc-3'));
    const [codex, claude, agy] = latest.drafts;
    act(() => latest.closeDraft(codex!.id));
    expect(latest.drafts).toEqual([claude, agy]);
    expect(latest.shownDraft).toEqual(agy);
    act(() => latest.draftStarted(agy!.id));
    expect(latest.drafts).toEqual([claude]);
    expect(latest.shownDraft).toBeUndefined();
    expect(selectSession).not.toHaveBeenCalled();
  });

  it('showing a closed new-session tab does nothing', () => {
    mount({ embedded: true, showTop: vi.fn(), selectSession: vi.fn() });
    act(() => latest.showDraft('gone'));
    expect(latest.shownDraft).toBeUndefined();
    expect(latest.shown).toBe(false);
  });
});
