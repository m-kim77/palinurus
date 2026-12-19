// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { SessionTabs, type SessionTabItem, type SessionTabsProps } from '../../src/sidepanel/sessions/SessionTabs';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const tabs: SessionTabItem[] = [
  { id: 'a', name: 'Codex ①', color: 'blue', dot: 'green', status: '대기' },
  { id: 'b', name: 'agy2 ①', color: 'green', dot: 'red', status: '승인 대기' },
  { id: 'c', name: 'Claude Code ①', color: 'purple', dot: 'orange', status: '작업 중', external: true },
  { id: 'd', name: 'Ended', color: 'grey', dot: 'none' },
];

describe('SessionTabs', () => {
  let host: HTMLDivElement;
  let root: Root;
  const onSelect = vi.fn();
  const onAdd = vi.fn();
  const onShowAll = vi.fn();
  const render = (over: Partial<SessionTabsProps> = {}) => act(() => root.render(<SessionTabs tabs={tabs} activeId="a" onSelect={onSelect} onAdd={onAdd} onShowAll={onShowAll} {...over} />));
  const tab = (id: string) => host.querySelector<HTMLButtonElement>(`[data-testid=session-tab-${id}]`)!;
  const press = (el: Element, key: string) => act(() => void el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));

  beforeEach(() => {
    setLang('ko');
    onSelect.mockReset();
    onAdd.mockReset();
    onShowAll.mockReset();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('renders one tab per session with its name and dot, and marks the active one', () => {
    render();

    expect(host.querySelectorAll('[role=tab]')).toHaveLength(4);
    expect(tab('a').getAttribute('aria-selected')).toBe('true');
    expect(tab('b').getAttribute('aria-selected')).toBe('false');
    expect(tab('b').textContent).toContain('agy2 ①');
    expect([...host.querySelectorAll('[role=tab]')].map((el) => el.querySelector('[data-dot]')?.getAttribute('data-dot') ?? null)).toEqual(['green', 'red', 'orange', null]);
  });

  it('names the status in words for assistive technology, not only by colour', () => {
    render();

    expect(tab('b').getAttribute('aria-label')).toBe('agy2 ① · 승인 대기');
    expect(tab('c').getAttribute('aria-label')).toBe('Claude Code ① · 외부 · 작업 중');
    expect(tab('d').getAttribute('aria-label')).toBe('Ended');
  });

  it('selects a session on click without doing anything else', () => {
    render();

    act(() => tab('b').click());

    expect(onSelect).toHaveBeenCalledWith('b');
    expect(onAdd).not.toHaveBeenCalled();
    expect(onShowAll).not.toHaveBeenCalled();
  });

  it('has the ＋ and ▾ buttons with Korean labels', () => {
    render();
    const add = host.querySelector<HTMLButtonElement>('[data-testid=session-add]')!;
    const all = host.querySelector<HTMLButtonElement>('[data-testid=session-all]')!;

    act(() => add.click());
    act(() => all.click());

    expect(add.getAttribute('aria-label')).toBe('세션 추가');
    expect(all.getAttribute('aria-label')).toBe('전체 세션');
    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(onShowAll).toHaveBeenCalledTimes(1);
  });

  it('reports whether the menus are open', () => {
    render({ addOpen: true });

    expect(host.querySelector('[data-testid=session-add]')!.getAttribute('aria-expanded')).toBe('true');
    expect(host.querySelector('[data-testid=session-all]')!.getAttribute('aria-expanded')).toBe('false');
  });

  it('puts only the active tab in the tab order', () => {
    render({ activeId: 'b' });

    expect(['a', 'b', 'c', 'd'].map((id) => tab(id).tabIndex)).toEqual([-1, 0, -1, -1]);
  });

  it('keeps the first tab reachable when no tab is active', () => {
    render({ activeId: undefined });

    expect(['a', 'b'].map((id) => tab(id).tabIndex)).toEqual([0, -1]);
  });

  it('moves with the arrow keys, wrapping at both ends, and selects what it lands on', () => {
    render();

    press(tab('a'), 'ArrowRight');
    press(tab('a'), 'ArrowLeft');
    press(tab('d'), 'ArrowRight');

    expect(onSelect.mock.calls.map((c) => c[0])).toEqual(['b', 'd', 'a']);
  });

  it('jumps with Home and End and moves the focus', () => {
    render();

    press(tab('b'), 'End');
    expect(document.activeElement).toBe(tab('d'));
    press(tab('d'), 'Home');
    expect(document.activeElement).toBe(tab('a'));
    expect(onSelect.mock.calls.map((c) => c[0])).toEqual(['d', 'a']);
  });

  it('leaves other keys alone', () => {
    render();
    const event = new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true });

    act(() => void tab('a').dispatchEvent(event));

    expect(event.defaultPrevented).toBe(false);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('does not select anything when there is only one tab', () => {
    render({ tabs: [tabs[0]!] });

    press(tab('a'), 'ArrowRight');

    expect(onSelect).not.toHaveBeenCalled();
  });

  it('renders just ＋ and ▾ when there is no session', () => {
    render({ tabs: [], activeId: undefined });

    expect(host.querySelectorAll('[role=tab]')).toHaveLength(0);
    expect(host.querySelector('[data-testid=session-add]')).not.toBeNull();
  });

  describe('close button', () => {
    const closable: SessionTabItem[] = tabs.map((item) => ({ ...item, closable: item.id !== 'd' }));
    const x = (id: string) => host.querySelector<HTMLButtonElement>(`[data-testid=session-tab-close-${id}]`);

    it('renders no ✕ without onClose, nor for tabs that are not closable', () => {
      render({ tabs: closable });
      expect(host.querySelectorAll('.ss-tab-x')).toHaveLength(0);

      render({ tabs: closable, onClose: vi.fn() });
      expect(x('a')).not.toBeNull();
      expect(x('d')).toBeNull();
    });

    it('closes with the ✕ and never selects', () => {
      const onClose = vi.fn();
      render({ tabs: closable, onClose });

      act(() => x('b')!.click());

      expect(onClose).toHaveBeenCalledWith('b');
      expect(onSelect).not.toHaveBeenCalled();
    });

    it('keeps the ✕ outside the tab button and labels it in Korean', () => {
      render({ tabs: closable, onClose: vi.fn() });

      expect(tab('b').contains(x('b'))).toBe(false);
      expect(x('b')!.getAttribute('aria-label')).toBe('agy2 ① 닫기');
    });

    it('disables the ✕ with its reason when closeDisabled', () => {
      const onClose = vi.fn();
      const items = closable.map((item) => (item.id === 'a' ? { ...item, closeDisabled: true, closeTitle: '실행 중에는 닫을 수 없습니다' } : item));
      render({ tabs: items, onClose });

      expect(x('a')!.disabled).toBe(true);
      expect(x('a')!.title).toBe('실행 중에는 닫을 수 없습니다');
      act(() => x('a')!.click());
      expect(onClose).not.toHaveBeenCalled();
    });

    it('closes a focused closable tab with Delete or Backspace, but not a disabled or plain one', () => {
      const onClose = vi.fn();
      const items = closable.map((item) => (item.id === 'a' ? { ...item, closeDisabled: true } : item));
      render({ tabs: items, onClose });

      press(tab('b'), 'Delete');
      press(tab('c'), 'Backspace');
      press(tab('a'), 'Delete');
      press(tab('d'), 'Delete');

      expect(onClose.mock.calls.map((c) => c[0])).toEqual(['b', 'c']);
    });
  });
});
