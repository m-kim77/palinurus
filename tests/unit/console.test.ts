import { describe, expect, it, vi } from 'vitest';

type Handler = (source: { tabId?: number }, method: string, params: unknown) => void;
const handlers: Handler[] = [];
vi.stubGlobal('chrome', {
  debugger: {
    onEvent: { addListener: (h: Handler) => handlers.push(h) },
    onDetach: { addListener: () => {} },
  },
});
const { consoleLog } = await import('../../src/lib/browser/console');
const emit = (method: string, params: unknown) => handlers.forEach((h) => h({ tabId: 7 }, method, params));

describe('console log', () => {
  it('reports uncaught exceptions and console.error during an action, collapsing repeats', () => {
    const t0 = Date.now();
    consoleLog.setAction(7, '클릭 [3]');
    emit('Runtime.exceptionThrown', {
      exceptionDetails: {
        text: 'Uncaught',
        lineNumber: 93,
        url: 'http://x.test/',
        exception: { description: "TypeError: Cannot set properties of null (setting 'textContent')\n    at HTMLButtonElement.onclick" },
      },
    });
    emit('Runtime.consoleAPICalled', { type: 'error', args: [{ type: 'string', value: 'save failed' }, { type: 'number', value: 500 }] });
    emit('Runtime.consoleAPICalled', { type: 'error', args: [{ type: 'string', value: 'save failed' }, { type: 'number', value: 500 }] });
    emit('Runtime.consoleAPICalled', { type: 'log', args: [{ type: 'string', value: 'ignored' }] });
    emit('Log.entryAdded', { entry: { level: 'error', source: 'network', text: 'Failed to load resource' } });
    consoleLog.setAction(7, undefined);
    const s = consoleLog.summarize(7, t0, { rawSites: [] });
    expect(s).toContain('JavaScript errors on the page during this action');
    expect(s).toContain("Uncaught TypeError: Cannot set properties of null (setting 'textContent') (/:94)");
    expect(s).toContain('console.error: save failed 500 ×2');
    expect(s).not.toContain('ignored');
    expect(s).not.toContain('Failed to load resource');
    expect(consoleLog.entries.every((e) => e.actionLabel === '클릭 [3]')).toBe(true);
    expect(consoleLog.summarize(8, t0, { rawSites: [] })).toBe('');
    expect(consoleLog.summarize(7, Date.now() + 1000, { rawSites: [] })).toBe('');
  });
});
