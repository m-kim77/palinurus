import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';

const removed: number[] = [];
vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, sendCommand: async () => ({}), attach: async () => {} },
  tabs: {
    onCreated: { addListener: () => {} },
    onUpdated: { addListener: () => {}, removeListener: () => {} },
    onRemoved: { addListener: () => {}, removeListener: () => {} },
    onReplaced: { addListener: () => {}, removeListener: () => {} },
    goForward: async () => {},
    get: async (id: number) => ({ id, url: 'https://example.com/' }),
    remove: async (id: number) => {
      removed.push(id);
    },
  },
  scripting: { executeScript: async () => [{ result: undefined }] },
});
const { executeTool } = await import('../../src/lib/agent/tools');

setLang('en');

interface FakeOpts {
  url?: string;
  /** Element names by ref, as describe() reports them. */
  names?: Record<number, string>;
  /** submitLabel(ref, focusedOnly): what the form submit / focused control would press. */
  formLabel?: string;
  focusedLabel?: string;
}

/** A tab with a few elements; records every action that reaches the page. */
function fakeBrowser(opts: FakeOpts = {}) {
  const calls: string[] = [];
  let url = opts.url ?? 'https://example.com/';
  const b = {
    tabId: 7,
    lastTarget: undefined,
    lastDropTarget: undefined,
    tab: async () => ({ id: 7, url }),
    snapshotText: async () => `<page_snapshot>${url}</page_snapshot>`,
    screenshot: async () => '',
    settle: async () => {},
    navTarget: async () => '',
    describe: async (ref: number) => (opts.names?.[ref] != null ? { role: 'button', name: opts.names[ref], tag: 'button' } : undefined),
    submitLabel: async (_ref: number, focusedOnly?: boolean) => (focusedOnly ? (opts.focusedLabel ?? '') : (opts.formLabel ?? '')),
    drag: vi.fn(async (from: number) => {
      calls.push(`drag ${from}`);
      return `Dragged [${from}]`;
    }),
    pressKey: vi.fn(async (key: string) => {
      calls.push(`press ${key}`);
    }),
    setFile: vi.fn(async () => 'Chose file'),
    evaluateJs: vi.fn(async (expr: string) => {
      calls.push(`eval ${expr}`);
      if (expr.includes('location')) url = 'https://evil.example/landing';
      if (expr.includes('throw')) throw new Error('Boom');
      return '1';
    }),
    back: vi.fn(async () => {
      calls.push('back');
      url = 'https://example.com/';
      return 'Went back';
    }),
    setUrl: (u: string) => {
      url = u;
    },
  };
  return { b, calls };
}

const ctxFor = (b: unknown, extra: object = {}) => ({ browser: b as never, folders: [], vision: false, ...extra });

beforeEach(() => {
  removed.length = 0;
});

describe('drag asks before touching a risky control (H2)', () => {
  it('asks about a risky drag source, even with dx/dy only, and does nothing when declined', async () => {
    const { b, calls } = fakeBrowser({ names: { 1: 'Delete account', 2: 'Trash' } });
    const confirm = vi.fn(async () => false);
    const r = await executeTool('drag', { from_ref: 1, dx: 0, dy: 0 }, ctxFor(b, { confirm }));
    expect(confirm).toHaveBeenCalledWith('Delete account', 'click', 'https://example.com');
    expect(r.declined).toBe(true);
    expect(calls).toEqual([]);
  });

  it('still asks about a risky destination', async () => {
    const { b, calls } = fakeBrowser({ names: { 1: 'Card A', 2: 'Delete forever' } });
    const confirm = vi.fn(async () => false);
    const r = await executeTool('drag', { from_ref: 1, to_ref: 2 }, ctxFor(b, { confirm }));
    expect(confirm).toHaveBeenCalledWith('Delete forever', 'click', 'https://example.com');
    expect(r.declined).toBe(true);
    expect(calls).toEqual([]);
  });

  it('does not ask for an everyday drag', async () => {
    const { b, calls } = fakeBrowser({ names: { 1: 'Card A', 2: 'Done' } });
    const confirm = vi.fn(async () => false);
    const r = await executeTool('drag', { from_ref: 1, to_ref: 2 }, ctxFor(b, { confirm }));
    expect(confirm).not.toHaveBeenCalled();
    expect(r.error).toBeUndefined();
    expect(calls).toEqual(['drag 1']);
  });
});

describe('press_key Space asks before activating a focused risky control (H3)', () => {
  it('asks about the focused button and does nothing when declined', async () => {
    const { b, calls } = fakeBrowser({ focusedLabel: 'Delete account' });
    const confirm = vi.fn(async () => false);
    for (const key of ['Space', ' ', 'Shift+Space']) {
      confirm.mockClear();
      const r = await executeTool('press_key', { key }, ctxFor(b, { confirm }));
      expect(confirm, key).toHaveBeenCalledWith('Delete account (Space)', 'click', 'https://example.com');
      expect(r.declined, key).toBe(true);
    }
    expect(calls).toEqual([]);
  });

  it('types a space in a text field without asking, even when the form would pay on submit', async () => {
    const { b, calls } = fakeBrowser({ formLabel: 'Pay now', focusedLabel: '' });
    const confirm = vi.fn(async () => false);
    const r = await executeTool('press_key', { key: 'Space' }, ctxFor(b, { confirm }));
    expect(confirm).not.toHaveBeenCalled();
    expect(r.error).toBeUndefined();
    expect(calls).toEqual(['press Space']);
  });

  it('gates a press_key without a key, which presses Enter', async () => {
    const { b, calls } = fakeBrowser({ formLabel: 'Pay now', focusedLabel: '' });
    const confirm = vi.fn(async () => false);
    const r = await executeTool('press_key', {}, ctxFor(b, { confirm }));
    expect(confirm).toHaveBeenCalledWith('Pay now (Enter)', 'click', 'https://example.com');
    expect(r.declined).toBe(true);
    expect(calls).toEqual([]);
  });
});

describe('uploads are always asked about in a chat or over MCP (U1)', () => {
  it('asks through confirmUpload when risky-click confirmation is off', async () => {
    const { b } = fakeBrowser();
    const confirmUpload = vi.fn(async () => false);
    const r = await executeTool('upload_file', { ref: 3, path: 'Docs/cv.pdf' }, ctxFor(b, { confirmUpload }));
    expect(confirmUpload).toHaveBeenCalledWith('Docs/cv.pdf → example.com', 'https://example.com');
    expect(r.declined).toBe(true);
    expect(b.setFile).not.toHaveBeenCalled();
  });

  it('prefers confirmUpload over the risky-click confirmer for uploads only', async () => {
    const { b } = fakeBrowser({ names: { 1: 'Delete account' } });
    const confirm = vi.fn(async () => true);
    const confirmUpload = vi.fn(async () => false);
    const r = await executeTool('upload_file', { ref: 3, path: 'a.txt' }, ctxFor(b, { confirm, confirmUpload }));
    expect(confirmUpload).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
    expect(r.declined).toBe(true);
  });
});
