// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HOVER_DELAY_MS, Info, placementFor } from '../../src/sidepanel/components/settings/Info';
import { setLang } from '../../src/lib/i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Info', () => {
  let host: HTMLDivElement;
  let root: Root;
  const button = () => host.querySelector<HTMLButtonElement>('[data-testid=info-btn]')!;
  const popover = () => host.querySelector('[data-testid=info-pop]');
  const wrap = () => host.querySelector<HTMLElement>('.info')!;
  const fire = (el: Element, type: string, init: MouseEventInit = {}) => act(() => void el.dispatchEvent(new MouseEvent(type, { bubbles: true, ...init })));

  beforeEach(() => {
    vi.useFakeTimers();
    setLang('ko');
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    act(() =>
      root.render(
        <>
          <h3>
            사이트 제한 <Info>자세한 설명</Info>
          </h3>
          <p data-testid="outside">다른 곳</p>
        </>,
      ),
    );
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  it('starts closed, with the text out of the page', () => {
    expect(popover()).toBeNull();
    expect(button().getAttribute('aria-expanded')).toBe('false');
    expect(button().getAttribute('aria-label')).toBe('설명 보기');
  });

  it('opens and closes on a press', () => {
    act(() => button().click());
    expect(popover()?.textContent).toBe('자세한 설명');
    expect(button().getAttribute('aria-expanded')).toBe('true');
    expect(button().getAttribute('aria-controls')).toBe(popover()!.id);
    act(() => button().click());
    expect(popover()).toBeNull();
  });

  it('opens after the pointer rests on it, and closes when the pointer leaves', () => {
    fire(button(), 'mouseover');
    act(() => void vi.advanceTimersByTime(HOVER_DELAY_MS - 1));
    expect(popover()).toBeNull();
    act(() => void vi.advanceTimersByTime(1));
    expect(popover()).not.toBeNull();
    fire(wrap(), 'mouseout', { relatedTarget: document.body });
    expect(popover()).toBeNull();
  });

  it('does not open when the pointer passes by before the delay', () => {
    fire(button(), 'mouseover');
    fire(wrap(), 'mouseout', { relatedTarget: document.body });
    act(() => void vi.advanceTimersByTime(HOVER_DELAY_MS * 2));
    expect(popover()).toBeNull();
  });

  it('stays open after the pointer leaves once it was pressed', () => {
    fire(button(), 'mouseover');
    act(() => button().click());
    fire(wrap(), 'mouseout', { relatedTarget: document.body });
    expect(popover()).not.toBeNull();
  });

  it('a press while it shows from hovering keeps it open', () => {
    fire(button(), 'mouseover');
    act(() => void vi.advanceTimersByTime(HOVER_DELAY_MS));
    act(() => button().click());
    fire(wrap(), 'mouseout', { relatedTarget: document.body });
    expect(popover()).not.toBeNull();
  });

  it('closes on Escape and gives focus back to the button', () => {
    act(() => button().click());
    act(() => void popover()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(popover()).toBeNull();
    expect(document.activeElement).toBe(button());
  });

  it('closes when the user presses somewhere else', () => {
    act(() => button().click());
    fire(host.querySelector('[data-testid=outside]')!, 'pointerdown');
    expect(popover()).toBeNull();
  });

  it('a press inside the open text keeps it open', () => {
    act(() => button().click());
    fire(popover()!, 'pointerdown');
    expect(popover()).not.toBeNull();
  });
});

describe('placementFor', () => {
  const rect = (left: number, top: number, width: number, height: number) => ({ left, top, width, height, right: left + width, bottom: top + height }) as DOMRect;
  const panel = { top: 0, bottom: 700 };

  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { value: 380, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 700, configurable: true });
  });

  it('stays below and in place when it fits', () => {
    expect(placementFor(rect(40, 120, 300, 150), rect(46, 100, 15, 15), panel)).toEqual({ shift: 0, up: false });
  });

  it('moves left so its right edge stays 8px inside the panel', () => {
    expect(placementFor(rect(120, 120, 300, 150), rect(126, 100, 15, 15), panel).shift).toBe(-48);
  });

  it('never moves past the left edge of the panel', () => {
    expect(placementFor(rect(20, 120, 400, 150), rect(26, 100, 15, 15), panel).shift).toBe(-12);
  });

  it('opens above when it does not fit below and there is more room above', () => {
    expect(placementFor(rect(40, 620, 300, 180), rect(46, 600, 15, 15), panel).up).toBe(true);
  });

  it('stays below when the room above is smaller still', () => {
    expect(placementFor(rect(40, 220, 300, 600), rect(46, 200, 15, 15), panel).up).toBe(false);
  });
});
