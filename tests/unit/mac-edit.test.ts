
import { expect, it, vi } from 'vitest';

it('dispatches macOS editing commands including both redo shortcuts', async () => {
  const event = { addListener: () => {} };
  vi.stubGlobal('chrome', { debugger: { onEvent: event, onDetach: event }, tabs: { onRemoved: event, onUpdated: event, onCreated: event, onReplaced: event } });
  vi.stubGlobal('navigator', { platform: 'MacIntel' });
  const { BrowserController } = await import('../../src/lib/browser/actions');
  const { debuggerManager } = await import('../../src/lib/browser/debugger');
  const send = vi.spyOn(debuggerManager, 'send').mockResolvedValue({});
  try {
    const browser = new BrowserController(1);
    for (const [combo, command] of Object.entries({
      'Cmd+A': 'selectAll', 'Cmd+C': 'copy', 'Cmd+V': 'paste', 'Cmd+X': 'cut', 'Cmd+Z': 'undo',
      'Cmd+Shift+Z': 'redo', 'Ctrl+Shift+Z': 'redo',
    })) {
      await browser.pressKey(combo);
      expect(send.mock.calls.at(-2)?.[2]).toMatchObject({ commands: [command], modifiers: combo.includes('Shift') ? 12 : 4 });
    }
  } finally {
    send.mockRestore();
    vi.unstubAllGlobals();
  }
});
