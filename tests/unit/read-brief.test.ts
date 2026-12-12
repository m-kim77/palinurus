import { describe, expect, it, vi } from 'vitest';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, attach: vi.fn(async () => {}), sendCommand: vi.fn(async () => ({})) },
  tabs: { onCreated: { addListener: () => {} }, onReplaced: { addListener: () => {}, removeListener: () => {} } },
});

const { briefSection, BRIEF } = await import('../../src/lib/read/brief');
const { executeTool } = await import('../../src/lib/agent/tools');
const P = { raw: false, mask: (s: string) => s };
type BrowserController = import('../../src/lib/browser/actions').BrowserController;

describe('text shown briefly during an action', () => {
  it('lists each text with how long it was visible', () => {
    expect(briefSection([{ text: 'Saved!', ms: 512 }, { text: 'Uploading…', ms: 1830 }], P)).toBe('Shown briefly during this action:\n- "Saved!" (visible 0.5 s)\n- "Uploading…" (visible 1.8 s)');
  });

  it('is empty when nothing came and went', () => {
    expect(briefSection([], P)).toBe('');
    expect(briefSection([{ text: ' x ', ms: 300 }], P)).toBe('');
  });

  it('merges duplicates, keeping the longest time and counting them', () => {
    expect(briefSection([{ text: 'Saved', ms: 400 }, { text: ' Saved ', ms: 900 }, { text: 'Saved', ms: 100 }], P)).toBe('Shown briefly during this action:\n- "Saved" (visible 0.9 s, 3 times)');
  });

  it('keeps at most 5 entries of 200 characters, masked before they are cut', () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ text: `Toast ${i}`, ms: 200 }));
    const lines = briefSection(many, P).split('\n');
    expect(lines).toHaveLength(1 + BRIEF.maxEntries);
    expect(lines.at(-1)).toContain('Toast 4');
    const secret = 'S3CRET-CODE';
    const long = 'w'.repeat(195) + secret + 'v'.repeat(50);
    const one = briefSection([{ text: long, ms: 300 }], { raw: false, mask: (s) => s.replaceAll(secret, '••••') });
    expect(one).not.toContain('S3C');
    expect(one).toContain(`${'w'.repeat(195)}••••v`);
    expect(one).toContain('…');
  });

  it('says less than 0.1 s for a flash', () => {
    expect(briefSection([{ text: 'Flash', ms: 40 }], P)).toContain('(visible <0.1 s)');
  });
});

describe('brief text in an action result', () => {
  function watchedBrowser(found: { text: string; ms: number }[] | null) {
    const calls: string[] = [];
    const b = {
      tabId: 2,
      tab: async () => ({ id: 2, url: 'https://app.test/' }),
      describe: async () => ({ role: 'button', name: 'Save', tag: 'button' }),
      click: async () => {
        calls.push('click');
        return 'Clicked [1] <button>';
      },
      settle: async () => {
        calls.push('settle');
      },
      startBrief: async () => {
        calls.push('start');
      },
      stopBrief: async () => {
        calls.push('stop');
        return found;
      },
      snapshot: async () => {
        calls.push('snapshot');
        return { url: 'https://app.test/', title: '', scrollY: 0, scrollHeight: 100, viewportHeight: 100, viewportWidth: 100, elements: [], omitted: 0, text: '', textTruncated: false };
      },
    } as unknown as BrowserController;
    return { b, calls };
  }

  it('watches from before the action until after it settled, and appends what came and went', async () => {
    const { b, calls } = watchedBrowser([{ text: 'Saved PIN 4321', ms: 500 }]);
    const out = await executeTool('click', { ref: 1 }, { browser: b, folders: [], vision: false, activeSecrets: new Set(['4321']) });
    expect(calls).toEqual(['start', 'click', 'settle', 'stop', 'snapshot']);
    expect(out.text).toContain('Shown briefly during this action:\n- "Saved PIN ••••" (visible 0.5 s)');
  });

  it('adds nothing when the page reported nothing, or a new document has no watch', async () => {
    for (const found of [[], null]) {
      const { b } = watchedBrowser(found);
      const out = await executeTool('click', { ref: 1 }, { browser: b, folders: [], vision: false });
      expect(out.text).not.toContain('Shown briefly');
    }
  });

  it('still stops the watch when the action fails', async () => {
    const { b, calls } = watchedBrowser([]);
    (b as unknown as { click: () => Promise<string> }).click = async () => {
      throw new Error('ref 1 not found');
    };
    const out = await executeTool('click', { ref: 1 }, { browser: b, folders: [], vision: false });
    expect(out.error).toBe(true);
    expect(calls).toContain('stop');
  });
});
