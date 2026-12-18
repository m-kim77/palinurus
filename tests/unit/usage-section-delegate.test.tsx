// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { USAGE_STORAGE_KEY, type RunRecord } from '../../src/lib/usage/store';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
setLang('en');

const rec = (o: Partial<RunRecord>): RunRecord => ({
  id: 'a', at: 1_700_000_000_000, source: 'chat', providerKind: 'ollama', model: 'chat-model', thinking: 'default',
  llmCalls: 1, toolCalls: 1, promptTokens: 100, outputTokens: 20, totalMs: 1000, reason: 'answer', ...o,
});

const { UsageSection } = await import('../../src/sidepanel/components/settings/UsageSection');

let host: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  const store = { [USAGE_STORAGE_KEY]: [rec({ id: 'c1' }), rec({ id: 'd1', source: 'delegate', model: 'delegate-model', promptTokens: 5000, outputTokens: 400 })] };
  vi.stubGlobal('chrome', {
    storage: { local: { get: async (k: string) => ({ [k]: (store as Record<string, unknown>)[k] }) }, onChanged: { addListener: () => {}, removeListener: () => {} } },
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<UsageSection />));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const q = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const models = () => [...host.querySelectorAll('.usage-model')].map((e) => e.textContent);

describe('the usage screen and delegated runs', () => {
  it('has a delegate chip that shows only the delegated runs', async () => {
    expect(models().sort()).toEqual(['chat-model', 'delegate-model']);

    await act(async () => q('usage-filter-delegate')!.click());

    expect(models()).toEqual(['delegate-model']);
    expect(q('usage-by-source')).toBeNull();
  });

  it('shows each source’s runs and tokens apart, under All', () => {
    const line = q('usage-by-source')!.textContent!;

    expect(line).toContain('Chat: 1 run');
    expect(line).toContain('Delegated: 1 run · 5.4k tok');
  });
});
