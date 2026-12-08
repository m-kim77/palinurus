import { describe, expect, it, vi } from 'vitest';
import type { ElementMeta } from '../../src/lib/browser/injected';
import type { Step } from '../../src/lib/agent/steps';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
  tabs: { onCreated: { addListener: () => {} } },
});

const { replaySteps } = await import('../../src/lib/agent/replay');

/** A page whose snapshot lists `metas`; records drags and key presses. */
function fakeBrowser(metas: ElementMeta[], labels: { form?: string; focused?: string } = {}) {
  return {
    tabId: 9,
    snapshot: async () => ({
      url: 'https://a.test',
      title: 'A',
      scrollY: 0,
      scrollHeight: 100,
      viewportHeight: 100,
      viewportWidth: 100,
      elements: [],
      omitted: 0,
      text: '',
      textTruncated: false,
      meta: metas,
    }),
    submitLabel: vi.fn(async (_ref: number, focusedOnly?: boolean) => (focusedOnly ? (labels.focused ?? '') : (labels.form ?? ''))),
    pressKey: vi.fn(async () => {}),
    drag: vi.fn(async () => ''),
    settle: vi.fn(async () => {}),
    tab: async () => ({ url: 'https://a.test' }),
  } as any;
}

const run = (browser: unknown, steps: Step[]) => replaySteps({ browser: browser as never, steps, signal: new AbortController().signal, locateTimeoutMs: 30 });

const card: ElementMeta = { role: 'button', name: 'Card A', tag: 'div', hint: 'card-a', hintAttr: 'data-testid' };
const done: ElementMeta = { role: 'region', name: 'Done', tag: 'div', hint: 'col-done', hintAttr: 'data-testid' };
const del: ElementMeta = { role: 'button', name: 'Delete account', tag: 'button', hint: 'del', hintAttr: 'data-testid' };

describe('replay stops before a risky Space press (H3)', () => {
  it('blocks Space on a focused risky button', async () => {
    const b = fakeBrowser([], { focused: 'Delete account' });
    const out = await run(b, [{ action: 'press', value: 'Space' }]);
    expect(out.riskyBlocked).toBe(true);
    expect(out.fallbackReason).toMatch(/Delete account \(Space\)/);
    expect(b.submitLabel).toHaveBeenCalledWith(0, true);
    expect(b.pressKey).not.toHaveBeenCalled();
  });

  it('presses Space in a text field of a risky form (no form-submit check for Space)', async () => {
    const b = fakeBrowser([], { form: 'Pay now', focused: '' });
    const out = await run(b, [{ action: 'press', value: 'Space' }]);
    expect(out.ok).toBe(true);
    expect(b.pressKey).toHaveBeenCalledWith('Space');
  });
});

describe('replay stops before a drag that touches a risky control (H2)', () => {
  it('blocks a drag whose source is risky (dx/dy)', async () => {
    const b = fakeBrowser([del]);
    const out = await run(b, [{ action: 'drag', target: del, dx: 0, dy: 0 }]);
    expect(out.riskyBlocked).toBe(true);
    expect(out.fallbackReason).toMatch(/Delete account/);
    expect(b.drag).not.toHaveBeenCalled();
  });

  it('blocks a drag whose source or destination is risky (to_ref)', async () => {
    const b1 = fakeBrowser([del, done]);
    expect((await run(b1, [{ action: 'drag', target: del, toTarget: done }])).riskyBlocked).toBe(true);
    expect(b1.drag).not.toHaveBeenCalled();
    const b2 = fakeBrowser([card, del]);
    expect((await run(b2, [{ action: 'drag', target: card, toTarget: del }])).riskyBlocked).toBe(true);
    expect(b2.drag).not.toHaveBeenCalled();
  });

  it('replays an everyday drag', async () => {
    const b = fakeBrowser([card, done]);
    const out = await run(b, [{ action: 'drag', target: card, toTarget: done }]);
    expect(out.ok).toBe(true);
    expect(b.drag).toHaveBeenCalledWith(1, { toRef: 2 });
  });
});
