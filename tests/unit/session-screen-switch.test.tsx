// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { DEFAULT_SETTINGS, type Settings } from '../../src/lib/settings-store';
import { ChatSection } from '../../src/sidepanel/components/settings/ChatSection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;

function mount(settings: Settings, save: (s: Settings) => Promise<void>) {
  act(() => root.render(<ChatSection settings={settings} save={save} />));
}
const box = () => host.querySelector<HTMLInputElement>('[data-testid="session-screen"]')!;

beforeEach(() => {
  setLang('en');
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('session screen switch', () => {
  it('renders on by default (G1)', () => {
    mount(DEFAULT_SETTINGS, vi.fn(async () => {}));
    expect(box().checked).toBe(true);
  });

  it('saves sessionScreen: true when turned on', () => {
    const save = vi.fn(async (_s: Settings) => {});
    mount({ ...DEFAULT_SETTINGS, sessionScreen: false }, save);
    act(() => box().click());
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].sessionScreen).toBe(true);
  });

  it('saves sessionScreen: false when turned off', () => {
    const save = vi.fn(async (_s: Settings) => {});
    mount({ ...DEFAULT_SETTINGS, sessionScreen: true }, save);
    expect(box().checked).toBe(true);
    act(() => box().click());
    expect(save.mock.calls[0][0].sessionScreen).toBe(false);
  });
});
