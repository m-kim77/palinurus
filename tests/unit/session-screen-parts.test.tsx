// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { stripSummary, waitingStrip, type AddTabPlan, type WorkTargetItem } from '../../src/sidepanel/sessions/screen-model';
import { WaitingStrip } from '../../src/sidepanel/sessions/WaitingStrip';
import { MoveTabSheet, WorkTargetRow } from '../../src/sidepanel/sessions/WorkTargetRow';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('session screen parts', () => {
  let host: HTMLDivElement;
  let root: Root;
  const q = (id: string) => host.querySelector<HTMLElement>(`[data-testid=${id}]`);
  const click = (id: string) => act(() => void q(id)!.click());

  beforeEach(() => {
    setLang('ko');
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  describe('WorkTargetRow', () => {
    const items: WorkTargetItem[] = [
      { id: 5, alias: 'T1', title: 'Shop', host: 'localhost:5173' },
      { id: 6, alias: 'T2', title: 'Docs', host: 'example.com' },
    ];

    it('names the tab in front and the count, and lists only the given tabs', () => {
      act(() => root.render(<WorkTargetRow items={items} viewing={6} onShow={vi.fn()} onAdd={vi.fn()} />));

      expect(q('work-target-current')!.textContent).toContain('T2 · example.com');
      expect(q('work-target-current')!.textContent).toContain('2개');
      click('work-target-current');
      expect(host.querySelectorAll('[role=menuitem]')).toHaveLength(2);
    });

    it('shows the saved-info state of the session, red when locked, and its click asks for the other state', () => {
      const onToggle = vi.fn();
      act(() => root.render(<WorkTargetRow items={items} viewing={5} onShow={vi.fn()} onAdd={vi.fn()} savedInfo={{ locked: false, vaultClosed: false, onToggle }} />));
      expect(q('work-target-saved')!.textContent).toBe('저장 정보 허용');
      expect(q('work-target-saved')!.className).not.toContain('locked');

      click('work-target-saved');
      expect(onToggle).toHaveBeenCalledTimes(1);

      act(() => root.render(<WorkTargetRow items={items} viewing={5} onShow={vi.fn()} onAdd={vi.fn()} savedInfo={{ locked: true, vaultClosed: false, onToggle }} />));
      expect(q('work-target-saved')!.textContent).toBe('저장 정보 잠김');
      expect(q('work-target-saved')!.className).toContain('locked');
    });

    it('has no saved-info button when the screen has no such state', () => {
      act(() => root.render(<WorkTargetRow items={items} viewing={5} onShow={vi.fn()} onAdd={vi.fn()} />));

      expect(q('work-target-saved')).toBeNull();
    });

    it('choosing a tab only brings it to the front', () => {
      const onShow = vi.fn();
      const onAdd = vi.fn();
      act(() => root.render(<WorkTargetRow items={items} viewing={undefined} onShow={onShow} onAdd={onAdd} />));

      click('work-target-current');
      click('work-target-item-6');

      expect(onShow).toHaveBeenCalledWith(6);
      expect(onAdd).not.toHaveBeenCalled();
      expect(q('work-target-list')).toBeNull();
    });

    it('＋ 이 탭 넣기 only asks; it is off, with the reason, when there is nothing to put in', () => {
      const onAdd = vi.fn();
      act(() => root.render(<WorkTargetRow items={items} viewing={5} onShow={vi.fn()} onAdd={onAdd} />));
      click('work-target-add');
      expect(onAdd).toHaveBeenCalledTimes(1);

      act(() => root.render(<WorkTargetRow items={[]} viewing={undefined} onShow={vi.fn()} onAdd={undefined} addHint="no page" />));
      expect((q('work-target-add') as HTMLButtonElement).disabled).toBe(true);
      expect(q('work-target-add')!.title).toBe('no page');
      expect((q('work-target-current') as HTMLButtonElement).disabled).toBe(true);
    });
  });

  describe('MoveTabSheet', () => {
    const taken: Extract<AddTabPlan, { kind: 'taken' }> = { kind: 'taken', owner: 'l2', ownerName: 'Codex ①', status: 'running', stops: true };

    it('names the session that has the tab and the run that would stop', () => {
      act(() => root.render(<MoveTabSheet plan={taken} sessionName="Claude Code ①" tabName="Shop · localhost" onConfirm={vi.fn()} onCancel={vi.fn()} />));

      expect(q('move-tab-sheet')!.getAttribute('role')).toBe('dialog');
      expect(q('move-tab-owner')!.textContent).toContain('Codex ①');
      expect(q('move-tab-owner')!.getAttribute('data-stops')).toBe('true');
      expect(q('move-tab-body')!.textContent).toContain('작업 중');
    });

    it('moves nothing until the user confirms; cancel and Escape leave', () => {
      const onConfirm = vi.fn();
      const onCancel = vi.fn();
      act(() => root.render(<MoveTabSheet plan={taken} sessionName="A" tabName="t" onConfirm={onConfirm} onCancel={onCancel} />));

      click('move-tab-cancel');
      act(() => void q('move-tab-sheet')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));

      expect(onConfirm).not.toHaveBeenCalled();
      expect(onCancel).toHaveBeenCalledTimes(2);
      click('move-tab-confirm');
      expect(onConfirm).toHaveBeenCalledTimes(1);
    });

    it('a free tab has no owner line', () => {
      act(() => root.render(<MoveTabSheet plan={{ kind: 'free' }} sessionName="A" tabName="t" onConfirm={vi.fn()} onCancel={vi.fn()} />));

      expect(q('move-tab-owner')).toBeNull();
    });
  });

  describe('WaitingStrip', () => {
    const items = waitingStrip([{ lane: 'l2', name: 'agy2 ①', color: 'green', facts: { activity: 'idle', pending: [{ id: 'a', kind: 'approval' }, { id: 'b', kind: 'help' }], done: false } }], undefined);

    it('is a small chip with the count and the full summary; the list opens on click and offers only a way to go there', () => {
      const onGo = vi.fn();
      act(() => root.render(<WaitingStrip items={items} onGo={onGo} />));

      const chip = q('waiting-chip')!;
      expect(chip.textContent).toBe('2');
      expect(chip.getAttribute('aria-label')).toBe(stripSummary(items)!.label);
      expect(chip.className).toContain('urgent');
      expect(q('waiting-popover')).toBeNull();
      click('waiting-chip');
      expect(q('waiting-strip-label')!.textContent).toContain('agy2 ①');
      expect(q('waiting-strip-label')!.textContent).toContain('승인 대기');
      expect(host.querySelectorAll('[data-testid="waiting-popover"] button')).toHaveLength(1);
      expect(host.textContent).not.toMatch(/허용|거부|Allow|Deny/);
      click('waiting-strip-go');
      expect(onGo).toHaveBeenCalledWith('l2');
      expect(q('waiting-popover')).toBeNull();
    });

    it('closes on Escape and on a press outside', () => {
      act(() => root.render(<WaitingStrip items={items} onGo={vi.fn()} />));
      click('waiting-chip');
      act(() => void q('waiting-popover')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
      expect(q('waiting-popover')).toBeNull();
      click('waiting-chip');
      act(() => void document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
      expect(q('waiting-popover')).toBeNull();
    });

    it('a delegated run waiting alone is a soft (orange) chip', () => {
      const soft = [{ lane: 'l3', name: 'A', color: 'green' as const, status: 'delegate-done' as const, count: 1 }];
      act(() => root.render(<WaitingStrip items={soft} onGo={vi.fn()} />));
      expect(q('waiting-chip')!.className).toContain('soft');
    });

    it('is empty when nothing waits', () => {
      act(() => root.render(<WaitingStrip items={[]} onGo={vi.fn()} />));

      expect(q('waiting-chip')).toBeNull();
    });
  });
});
