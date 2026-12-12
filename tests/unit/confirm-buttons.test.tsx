// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIRM_GUARD_MS, ConfirmButtons } from '../../src/sidepanel/components/ConfirmButtons';
import type { ConfirmChoice } from '../../src/lib/agent/allow';
import { setLang } from '../../src/lib/i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('ConfirmButtons', () => {
  let host: HTMLDivElement;
  let root: Root;
  const answers: ConfirmChoice[] = [];
  const button = (id: string) => host.querySelector<HTMLButtonElement>(`[data-testid=t-${id}]`)!;

  beforeEach(() => {
    vi.useFakeTimers();
    answers.length = 0;
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    act(() => root.render(<ConfirmButtons kind="click" host="https://shop.example" answer={(c) => answers.push(c)} testPrefix="t" />));
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  it('ignores clicks until the guard time has passed', () => {
    // Arrange: the bar has just appeared
    expect(button('allow').disabled).toBe(true);
    expect(button('deny').disabled).toBe(true);

    // Act
    act(() => button('allow').click());

    // Assert
    expect(answers).toEqual([]);
  });

  it('answers once the guard time has passed', () => {
    act(() => void vi.advanceTimersByTime(CONFIRM_GUARD_MS));

    act(() => button('allow').click());
    act(() => button('deny').click());

    expect(answers).toEqual(['once', 'deny']);
  });

  it('does not let Enter approve', () => {
    act(() => void vi.advanceTimersByTime(CONFIRM_GUARD_MS));
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });

    act(() => void button('allow').dispatchEvent(enter));

    // A prevented keydown is what stops the browser from turning Enter into a click.
    expect(enter.defaultPrevented).toBe(true);
    expect(answers).toEqual([]);
  });

  it('puts deny and allow-once first, with the wider grants on a second line', () => {
    const main = [...host.querySelectorAll('.confirm-main button')].map((b) => b.getAttribute('data-testid'));
    const more = [...host.querySelectorAll('.confirm-more button')].map((b) => b.getAttribute('data-testid'));

    expect(main).toEqual(['t-deny', 't-allow']);
    expect(more).toEqual(['t-allow-session', 't-allow-site']);
  });
});

describe('ConfirmButtons with "Don\'t ask again for this button on this site"', () => {
  let host: HTMLDivElement;
  let root: Root;
  const answers: ConfirmChoice[] = [];
  const rule = () => host.querySelector<HTMLButtonElement>('[data-testid=t-allow-rule]');
  const render = (props: { kind: 'click' | 'pay'; offerRule?: boolean }) => act(() => root.render(<ConfirmButtons kind={props.kind} offerRule={props.offerRule} host="https://shop.example" answer={(c) => answers.push(c)} testPrefix="t" />));

  beforeEach(() => {
    setLang('ko');
    vi.useFakeTimers();
    answers.length = 0;
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  it('is offered when asked for, pay buttons included, and answers "rule" after the guard time', () => {
    render({ kind: 'pay', offerRule: true });
    expect(rule()!.textContent).toBe('이 사이트의 이 버튼은 앞으로 묻지 않기');
    expect(rule()!.disabled).toBe(true);
    act(() => void vi.advanceTimersByTime(CONFIRM_GUARD_MS));
    act(() => rule()!.click());
    expect(answers).toEqual(['rule']);
  });

  it('is not offered otherwise', () => {
    render({ kind: 'click' });
    expect(rule()).toBeNull();
  });
});
