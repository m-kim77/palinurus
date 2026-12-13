// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import { clearOverlay, glideCursor, paintOverlay, setOverlayHidden } from '../../src/lib/activity/overlay-page';

const paint = { color: '#D97757', text: 'Sonnet 5.5 · 클릭 중', arrive: null, border: true, who: 'Sonnet 5.5' };
const host = () => document.querySelector<HTMLElement>('[data-palinurus="activity"]');

beforeEach(() => clearOverlay());

describe('page indicators', () => {
  it('draws one host outside <body>, out of the way of clicks, snapshots and page text', () => {
    expect(paintOverlay(paint)).toBe(true);
    expect(paintOverlay({ ...paint, text: 'Sonnet 5.5 · 입력 중' })).toBe(true);
    const all = document.querySelectorAll('[data-palinurus="activity"]');
    expect(all).toHaveLength(1);
    const h = host()!;
    expect(h.parentElement).toBe(document.documentElement);
    expect(h.getAttribute('aria-hidden')).toBe('true');
    expect(h.style.pointerEvents).toBe('none');
    // A closed shadow root: the page and the AI's readers see no text in it.
    expect(h.shadowRoot).toBeNull();
    expect(document.body.textContent).not.toContain('Sonnet');
  });

  it('moves the cursor only where indicators are drawn, hides for captures and goes away', () => {
    expect(glideCursor(10, 10, 100, true)).toBe(false);
    paintOverlay(paint);
    expect(glideCursor(120, 80, 100, true)).toBe(true);
    setOverlayHidden(true);
    expect(host()!.style.visibility).toBe('hidden');
    setOverlayHidden(false);
    expect(host()!.style.visibility).toBe('visible');
    clearOverlay();
    expect(host()).toBeNull();
    expect(glideCursor(10, 10, 100, false)).toBe(false);
  });

  it('draws again after the page removed the host', () => {
    paintOverlay(paint);
    host()!.remove();
    expect(paintOverlay(paint)).toBe(true);
    expect(host()).not.toBeNull();
  });
});
