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
