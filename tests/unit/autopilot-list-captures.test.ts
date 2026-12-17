import { describe, expect, it, vi } from 'vitest';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
  tabs: { onCreated: { addListener: () => {} } },
});

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
let during = false;

vi.mock('../../src/lib/agent/agent', async () => {
  const { hasCaptures, saveCapture } = await import('../../src/lib/files/captures');
  return {
    runAgent: async ({ onEvent }: { onEvent: (e: unknown) => void }) => {
      await saveCapture(undefined, 'shot.png', PNG);
      during = hasCaptures(undefined);
      onEvent({ type: 'done', reason: 'answer' });
    },
  };
});
vi.mock('../../src/lib/agent/prompt', () => ({ buildUserTurn: async () => ({ content: 'x', images: [] }) }));
vi.mock('../../src/lib/providers', () => ({ createClient: () => ({}) }));
vi.mock('../../src/lib/browser/actions', () => ({ BrowserController: class {}, isControllableUrl: () => true }));

const { listFromPage } = await import('../../src/lib/autopilot/ai');
const { hasCaptures } = await import('../../src/lib/files/captures');

describe('captures of an autopilot list run', () => {
  it('exist while the run works and are gone when it ends', async () => {
    await listFromPage({ id: 'p', name: 'p', kind: 'openai', baseUrl: 'https://x.test/v1', model: 'm' }, { id: 1, url: 'https://x.test/' }, 'goal', undefined, new AbortController().signal);
    expect(during).toBe(true);
    expect(hasCaptures(undefined)).toBe(false);
  });
});
