import { describe, expect, it, vi } from 'vitest';

const listeners: ((source: { tabId?: number }, method: string, params: unknown) => void)[] = [];
vi.stubGlobal('chrome', {
  debugger: {
    onEvent: { addListener: (f: (typeof listeners)[number]) => listeners.push(f) },
    onDetach: { addListener: () => {} },
    sendCommand: () => Promise.resolve(),
  },
});
const { dialogs } = await import('../../src/lib/browser/dialogs');

function openDialog(tabId: number, type: string, message: string) {
  for (const f of listeners) f({ tabId }, 'Page.javascriptDialogOpening', { type, message });
}

describe('dialog notes are masked before they reach the model', () => {
  it('hides a credential the page put in an alert', () => {
    dialogs.begin(7);
    openDialog(7, 'alert', 'Your token=DIALOGcanary4f8e2a9b ready');
    const text = dialogs.takeNotes(7, { raw: false, mask: (s) => s }).join(' ');
    expect(text).not.toContain('DIALOGcanary');
    expect(text).toContain('alert');
    dialogs.end(7);
  });

  it('masks before cutting a long message, so a token at the cut is not half shown', () => {
    dialogs.begin(8);
    openDialog(8, 'confirm', `${'x '.repeat(143)}api_key=CUTcanary9a7b3c5d1e2f`);
    const text = dialogs.takeNotes(8, { raw: false, mask: (s) => s }).join(' ');
    expect(text).not.toMatch(/CUTcan|9a7b3c/);
    dialogs.end(8);
  });

  it('shows the message as it was on a raw site, typed secrets still hidden', () => {
    dialogs.begin(9);
    openDialog(9, 'alert', 'token=RAWshown123456 typed=hunter2pass');
    const text = dialogs.takeNotes(9, { raw: true, mask: (s) => s.replace('hunter2pass', '••••') }).join(' ');
    expect(text).toContain('RAWshown123456');
    expect(text).not.toContain('hunter2pass');
    dialogs.end(9);
  });
});

it('reports a rejected dialog command without claiming success', async () => {
  const send = vi.spyOn(chrome.debugger, 'sendCommand').mockRejectedValueOnce(new Error('failed'));
  dialogs.begin(10);
  try {
    openDialog(10, 'alert', 'hello');
    await Promise.resolve();
    const text = dialogs.takeNotes(10, { raw: false, mask: (s) => s }).join(' ');
    expect(text).toContain('could not');
    expect(text).not.toContain('closed with OK');
  } finally {
    dialogs.end(10);
    send.mockRestore();
  }
});
