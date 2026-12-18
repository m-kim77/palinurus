// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { DEFAULT_SETTINGS } from '../../src/lib/settings-store';
import type { Settings } from '../../src/lib/settings';
import { StartWithField } from '../../src/sidepanel/components/settings/StartWithField';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const provider = { id: 'p1', name: 'gemma', kind: 'openai' as const, baseUrl: 'https://llm.test/v1', model: 'g-1' };
const terminal = {
  connectionState: 'connected' as const,
  hello: { type: 'hello' as const, version: '0.1.3', os: 'darwin', agents: [{ id: 'codex', name: 'Codex', tier: 'full' as const }] },
  sessions: [],
};
const base: Settings = {
  ...DEFAULT_SETTINGS,
  providers: [provider],
  terminal: { enabled: true },
  accounts: [{ id: 'codex2', cli: 'codex', name: 'codex2', env: { CODEX_HOME: '/Users/me/.codex-second' } }],
};

describe('StartWithField (시작할 AI)', () => {
  let host: HTMLDivElement;
  let root: Root;
  const save = vi.fn(async (_s: Settings) => {});
  const select = () => host.querySelector<HTMLSelectElement>('[data-testid="start-with"]')!;
  const show = (settings: Settings, t: typeof terminal | null = terminal) => act(() => root.render(<StartWithField settings={settings} save={save} terminal={t ?? undefined} />));
  const pick = (value: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select(), value);
      select().dispatchEvent(new Event('change', { bubbles: true }));
    });

  beforeEach(() => {
    setLang('ko');
    save.mockClear();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('lists the models and the CLIs with their accounts, and saves only an id', () => {
    show(base);
    expect([...select().options].map((o) => o.value)).toEqual(['', 'connection|p1', 'account|default:codex', 'account|codex2']);
    pick('account|codex2');
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ startWith: { kind: 'account', id: 'codex2' } }));
    pick('connection|p1');
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ startWith: { kind: 'connection', id: 'p1' } }));
  });

  it('clears the choice', () => {
    show({ ...base, startWith: { kind: 'connection', id: 'p1' } });
    pick('');
    expect(save.mock.calls.at(-1)![0].startWith).toBeUndefined();
  });

  it('offers no CLI while the helper is off', () => {
    show(base, null);
    expect([...select().options].map((o) => o.value)).toEqual(['', 'connection|p1']);
  });

  it('keeps a chosen AI that is gone selected and says so, instead of choosing another', () => {
    show({ ...base, startWith: { kind: 'account', id: 'codex-gone' } });
    expect(select().value).toBe('account|codex-gone');
    expect(host.textContent).toContain('지금 쓸 수 없습니다');
    expect(save).not.toHaveBeenCalled();
  });
});
