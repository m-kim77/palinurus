// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { LimitsSection, type LimitsSectionProps } from '../../src/sidepanel/sessions/LimitsSection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = new Date(2026, 11, 18, 12, 0, 0).getTime();

describe('LimitsSection', () => {
  let host: HTMLDivElement;
  let root: Root;
  const render = (props: Partial<LimitsSectionProps>) => act(() => root.render(<LimitsSection rows={undefined} now={NOW} {...props} />));
  const row = (label: string) => host.querySelector<HTMLElement>(`[data-testid="limit-${label}"]`)!;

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

  it('shows each window with remaining percent, used percent and reset time', () => {
    render({
      title: 'Codex',
      rows: [
        { label: '5시간', usedPercent: 31, resetsAt: NOW + 160 * 60_000 },
        { label: '주간', usedPercent: 71, resetsAt: new Date(2026, 11, 21, 3, 31).getTime() },
      ],
    });

    expect(host.querySelector('h4')!.textContent).toBe('Codex 남은 한도');
    expect(row('5시간').textContent).toContain('69% 남음');
    expect(row('5시간').textContent).toContain('31% 사용 · 2시간 40분 뒤 초기화');
    expect(row('주간').textContent).toContain('12월 21일 03:31 초기화');
  });

  it('draws the bar from the remaining percent', () => {
    render({ rows: [{ label: '5시간', usedPercent: 31 }] });

    const meter = row('5시간').querySelector('[role=meter]')!;
    expect(meter.getAttribute('aria-valuenow')).toBe('69');
    expect(meter.querySelector('i')!.style.width).toBe('69%');
  });

  it('keeps plenty remaining in the normal colour', () => {
    render({ rows: [{ label: '5시간', usedPercent: 69 }] });

    expect(row('5시간').dataset.level).toBe('ok');
    expect(row('5시간').className).not.toMatch(/low|out/);
  });

  it('turns orange at 30% remaining and red at 5%', () => {
    render({
      rows: [
        { label: 'a', usedPercent: 70 },
        { label: 'b', usedPercent: 71 },
        { label: 'c', usedPercent: 95 },
        { label: 'd', usedPercent: 94 },
      ],
    });

    expect(['a', 'b', 'c', 'd'].map((l) => row(l).dataset.level)).toEqual(['low', 'low', 'out', 'low']);
    expect(row('a').className).toContain('low');
    expect(row('c').className).toContain('out');
  });

  it('says the level in words on the bar, not only by colour', () => {
    render({ rows: [{ label: 'a', usedPercent: 80 }, { label: 'c', usedPercent: 98 }] });

    expect(row('a').querySelector('[role=meter]')!.getAttribute('aria-valuetext')).toBe('20% 남음, 적음');
    expect(row('c').querySelector('[role=meter]')!.getAttribute('aria-valuetext')).toBe('2% 남음, 거의 없음');
  });

  it('suggests another account only when a window is used up', () => {
    render({ rows: [{ label: 'a', usedPercent: 99 }] });
    expect(host.textContent).not.toContain('다른 계정');

    render({ rows: [{ label: 'a', usedPercent: 100 }] });
    expect(host.textContent).toContain('다른 계정으로 새 터미널');
    expect(row('a').dataset.level).toBe('out');
  });

  it('does not suggest another account for 99.6% used', () => {
    render({ rows: [{ label: 'a', usedPercent: 99.6 }] });

    expect(row('a').dataset.level).toBe('out');
    expect(host.textContent).not.toContain('다른 계정');
  });

  it('says an unsupported CLI gives no limit, even with rows', () => {
    render({ mode: 'unsupported', title: 'OpenCode', rows: [{ label: 'a', usedPercent: 10 }] });

    expect(host.textContent).toContain('남은 한도를 알려주지 않음');
    expect(host.querySelector('[role=meter]')).toBeNull();
  });

  it.each(['loading', 'none'] as const)('shows nothing in %s mode', (mode) => {
    render({ mode, title: 'Codex', rows: [{ label: 'a', usedPercent: 10 }] });

    expect(host.innerHTML).toBe('');
  });

  it('shows the source and account when given', () => {
    render({ rows: [{ label: 'a', usedPercent: 10 }], source: 'Codex 세션 기록', account: 'CODEX_HOME=~/.codex-second' });

    expect(host.textContent).toContain('출처: Codex 세션 기록 · 계정: CODEX_HOME=~/.codex-second');
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['empty', []],
    ['only invalid rows', [{ label: 'a', usedPercent: Number.NaN }, { label: 'b', usedPercent: 120 }]],
  ])('renders nothing for %s rows', (_name, rows) => {
    render({ rows, title: 'Codex', source: 'x' });

    expect(host.innerHTML).toBe('');
  });

  it('drops a bad row but shows the good one', () => {
    render({ rows: [{ label: 'bad', usedPercent: 500 }, { label: 'good', usedPercent: 10 }] });

    expect(host.querySelector('[data-testid="limit-bad"]')).toBeNull();
    expect(row('good')).not.toBeNull();
  });

  it('shows a row without a reset time', () => {
    render({ rows: [{ label: 'a', usedPercent: 10 }] });

    expect(row('a').textContent).toContain('10% 사용');
    expect(row('a').textContent).not.toContain('초기화');
  });
});
