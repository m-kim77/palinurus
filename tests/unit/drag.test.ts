import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';

/** Elements in page coordinates; the viewport is 800×600 and scrolls vertically only. */
let elements: Record<number, { x: number; y: number; draggable?: boolean }> = {};
let scrollY = 0;
const cdp: { method: string; params: any }[] = [];
/** Makes one CDP call fail, to check the mouse button is let go. */
let failOn: ((method: string, params: any) => boolean) | undefined;
let evaluateNever = false;

vi.stubGlobal('chrome', {
  debugger: {
    onEvent: { addListener: () => {} },
    onDetach: { addListener: () => {} },
    attach: async () => {},
    sendCommand: async (_t: unknown, method: string, params: any) => {
      cdp.push({ method, params });
      if (failOn?.(method, params)) throw new Error(`${method} failed`);
      if (method === 'Runtime.evaluate' && evaluateNever) return new Promise(() => {});
      return {};
    },
  },
  tabs: { onCreated: { addListener: () => {} } },
  scripting: {
    // A stand-in for locateRef: scrolls the element to the middle of the viewport when asked.
    executeScript: async ({ func, args }: { func: { name: string }; args: unknown[] }) => {
      if (func.name !== 'locateRef') return [{ result: true }];
      const [ref, , scroll = true] = args as [number, boolean, boolean];
      const el = elements[ref];
      if (!el) return [{ result: { ok: false, error: `ref ${ref} not found` } }];
      if (scroll) scrollY = Math.max(0, el.y - 300);
      const y = el.y - scrollY;
      const inView = el.x >= 0 && y >= 0 && el.x <= 800 && y <= 600;
      return [{ result: { ok: true, x: el.x, y, inView, draggable: !!el.draggable, viewport: { w: 800, h: 600 }, tag: 'div', target: { role: 'button', name: `el${ref}`, tag: 'div' } } }];
    },
  },
});

const { BrowserController } = await import('../../src/lib/browser/actions');

const mouse = () => cdp.filter((c) => c.method === 'Input.dispatchMouseEvent').map((c) => c.params.type);

beforeEach(() => {
  setLang('en');
  elements = {};
  scrollY = 0;
  cdp.length = 0;
  failOn = undefined;
  evaluateNever = false;
});

describe('drag needs real movement (H2)', () => {
  it('refuses a drag by (0, 0) or a few pixels before pressing: that would be a click', async () => {
    elements = { 1: { x: 100, y: 100 } };
    const b = new BrowserController(1);
    await expect(b.drag(1, { dx: 0, dy: 0 })).rejects.toThrow(/would not move/);
    await expect(b.drag(1, { dx: 2, dy: -2 })).rejects.toThrow(/would not move/);
    expect(mouse()).not.toContain('mousePressed');
  });

  it('refuses a drag onto an element at the same point', async () => {
    elements = { 1: { x: 100, y: 100 }, 2: { x: 101, y: 100 } };
    const b = new BrowserController(1);
    await expect(b.drag(1, { toRef: 2 })).rejects.toThrow(/would not move/);
    expect(mouse()).not.toContain('mousePressed');
  });
});

describe('drag checks both ends are on screen (M9)', () => {
  it('refuses when the source leaves the screen once the destination is scrolled into view', async () => {
    elements = { 1: { x: 100, y: 100 }, 2: { x: 100, y: 1500 } };
    const b = new BrowserController(1);
    await expect(b.drag(1, { toRef: 2 })).rejects.toThrow(/\[1\] is off the screen.*scroll.*dx\/dy/i);
    expect(mouse()).not.toContain('mousePressed');
  });

  it('refuses a dx/dy end point outside the viewport', async () => {
    elements = { 1: { x: 100, y: 100 } };
    const b = new BrowserController(1);
    await expect(b.drag(1, { dx: 0, dy: 900 })).rejects.toThrow(/end point .* is off the screen/i);
    expect(mouse()).not.toContain('mousePressed');
  });

  it('drags when both ends are visible', async () => {
    elements = { 1: { x: 100, y: 100 }, 2: { x: 300, y: 400 } };
    const b = new BrowserController(1);
    await expect(b.drag(1, { toRef: 2 })).resolves.toBe('Dragged [1] to [2]');
    expect(mouse().filter((t) => t === 'mousePressed')).toHaveLength(1);
    expect(mouse().at(-1)).toBe('mouseReleased');
  });
});

describe('drag always lets go of the mouse after pressing (M9)', () => {
  it('releases the button when a move fails mid-drag', async () => {
    elements = { 1: { x: 100, y: 100 } };
    failOn = (m, p) => m === 'Input.dispatchMouseEvent' && p.type === 'mouseMoved' && p.buttons === 1;
    const b = new BrowserController(1);
    await expect(b.drag(1, { dx: 50, dy: 0 })).rejects.toThrow(/failed/);
    expect(mouse()).toEqual(['mouseMoved', 'mousePressed', 'mouseMoved', 'mouseReleased']);
  });

  it('releases the button when an HTML5 drop fails', async () => {
    elements = { 1: { x: 100, y: 100, draggable: true }, 2: { x: 300, y: 100 } };
    failOn = (m, p) => m === 'Input.dispatchDragEvent' && p.type === 'drop';
    const b = new BrowserController(1);
    await expect(b.drag(1, { toRef: 2 })).rejects.toThrow(/failed/);
    expect(mouse().at(-1)).toBe('mouseReleased');
  });
});

describe('evaluate_js timeout (S5b)', () => {
  it('says the script may still be running when the wait for its result times out', async () => {
    evaluateNever = true;
    const b = new BrowserController(1);
    await expect(b.evaluateJs('new Promise(() => {})', 4000, undefined, 30)).rejects.toThrow(/may still be running/);
  });
});
