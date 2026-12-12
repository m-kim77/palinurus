// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LevelChips } from '../../src/sidepanel/components/autoallow/LevelChips';
import type { AllowKind } from '../../src/lib/autoallow/rules';
import { setLang } from '../../src/lib/i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('LevelChips', () => {
  let host: HTMLDivElement;
  let root: Root;
  const chip = (k: string) => host.querySelector<HTMLButtonElement>(`[data-testid=autonomy-chip-${k}]`)!;
  const render = (kinds: AllowKind[], onToggle = vi.fn()) => {
    act(() => root.render(<LevelChips kinds={kinds} onToggle={onToggle} />));
    return onToggle;
  };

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

  it('puts each of the six kinds on one side, under the new wording', () => {
    render(['save', 'upload']);
    expect(host.querySelector('[data-testid=autonomy-unasked]')!.textContent).toContain('승인·적용');
    expect(host.querySelector('[data-testid=autonomy-asked]')!.textContent).toContain('계정·본인인증');
    expect(host.textContent).toContain('바로 실행');
    expect(host.textContent).toContain('확인 후 실행');
    expect(host.textContent).not.toContain('묻지 않고');
    expect(host.querySelectorAll('button[data-testid^=autonomy-chip-]')).toHaveLength(6);
  });

  it('says in its pressed state and name which side a chip is on and what a press does', () => {
    render(['save']);
    expect(chip('save').getAttribute('aria-pressed')).toBe('true');
    expect(chip('pay').getAttribute('aria-pressed')).toBe('false');
    // A stable name; the state is in aria-pressed, the hint in the description.
    expect(chip('pay').getAttribute('aria-label')).toBe('결제·구매');
    expect(chip('pay').title).toMatch(/확인 후 실행.*바로 실행/);
    expect(chip('pay').type).toBe('button');
  });

  it('moves a kind when clicked, and works from the keyboard as a button', () => {
    const onToggle = render([]);
    act(() => chip('pay').click());
    expect(onToggle).toHaveBeenCalledWith('pay');
    chip('delete').focus();
    expect(document.activeElement).toBe(chip('delete'));
  });

  it('keeps focus on the moved chip, now on the other side', () => {
    const onToggle = render([]);
    chip('save').focus();
    act(() => chip('save').click());
    expect(onToggle).toHaveBeenCalledWith('save');
    render(['save'], onToggle);
    expect(document.activeElement).toBe(chip('save'));
    expect(chip('save').getAttribute('aria-pressed')).toBe('true');
  });

  it('can be shown read-only, while the old "ask nothing" switch is on', () => {
    act(() => root.render(<LevelChips kinds={[]} onToggle={vi.fn()} disabled />));
    expect(chip('pay').disabled).toBe(true);
  });
});
