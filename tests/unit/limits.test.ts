import { beforeEach, describe, expect, it } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { formatReset, limitLevel, limitViews, MAX_LIMIT_ROWS } from '../../src/sidepanel/sessions/limits';

const NOW = new Date(2026, 11, 18, 12, 0, 0).getTime();
const MIN = 60_000;

describe('limitLevel', () => {
  it.each([
    [100, 'ok'],
    [31, 'ok'],
    [30, 'low'],
    [6, 'low'],
    [5, 'out'],
    [0, 'out'],
  ])('%s%% remaining is %s', (remaining, level) => {
    expect(limitLevel(remaining)).toBe(level);
  });
});

describe('limitViews', () => {
  beforeEach(() => setLang('ko'));

  it('turns used percent into remaining percent and a level', () => {
    const [ok, low, out] = limitViews(
      [
        { label: '5시간', usedPercent: 31 },
        { label: '주간', usedPercent: 71 },
        { label: 'x', usedPercent: 96 },
      ],
      NOW,
    );

    expect([ok?.remainingPercent, ok?.level]).toEqual([69, 'ok']);
    expect([low?.remainingPercent, low?.level]).toEqual([29, 'low']);
    expect([out?.remainingPercent, out?.level]).toEqual([4, 'out']);
  });

  it('colours by the percent it shows, so 30.4 left (shown as 30) is already orange', () => {
    const [v] = limitViews([{ label: '5시간', usedPercent: 69.6 }], NOW);

    expect(v).toMatchObject({ remainingPercent: 30, usedPercent: 70, level: 'low' });
  });

  it.each([
    ['not a number', Number.NaN],
    ['infinite', Number.POSITIVE_INFINITY],
    ['negative', -1],
    ['over 100', 100.5],
    ['a string', '40' as unknown as number],
    ['missing', undefined as unknown as number],
  ])('leaves out a row whose percent is %s', (_why, usedPercent) => {
    expect(limitViews([{ label: '5시간', usedPercent }], NOW)).toEqual([]);
  });

  it('leaves out a row without a label but keeps the others', () => {
    const views = limitViews([{ label: ' ', usedPercent: 10 }, { label: '주간', usedPercent: 10 }], NOW);

    expect(views.map((v) => v.label)).toEqual(['주간']);
  });

  it('shows nothing for missing data', () => {
    expect(limitViews(undefined, NOW)).toEqual([]);
    expect(limitViews(null, NOW)).toEqual([]);
    expect(limitViews('nope' as never, NOW)).toEqual([]);
    expect(limitViews([], NOW)).toEqual([]);
  });

  it('is exhausted only by the real value, not the rounded one', () => {
    const [almost, out] = limitViews([{ label: 'a', usedPercent: 99.6 }, { label: 'b', usedPercent: 100 }], NOW);

    expect([almost?.remainingPercent, almost?.exhausted, almost?.level]).toEqual([0, false, 'out']);
    expect([out?.remainingPercent, out?.exhausted]).toEqual([0, true]);
  });

  it('keeps a row whose reset time is wrong, without the time', () => {
    const [v] = limitViews([{ label: '5시간', usedPercent: 10, resetsAt: Number.NaN }], NOW);

    expect(v?.resetText).toBeUndefined();
    expect(v?.remainingPercent).toBe(90);
  });

  it('caps the number of rows', () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({ label: `w${i}`, usedPercent: 1 }));

    expect(limitViews(rows, NOW)).toHaveLength(MAX_LIMIT_ROWS);
  });
});

describe('formatReset', () => {
  beforeEach(() => setLang('ko'));

  it('says hours and minutes within a day', () => {
    expect(formatReset(NOW + 160 * MIN, NOW)).toBe('2시간 40분 뒤');
    expect(formatReset(NOW + 120 * MIN, NOW)).toBe('2시간 뒤');
    expect(formatReset(NOW + 38 * MIN, NOW)).toBe('38분 뒤');
    expect(formatReset(NOW + 5_000, NOW)).toBe('1분 뒤');
  });

  it('gives the date and time after a day', () => {
    expect(formatReset(new Date(2026, 11, 21, 3, 31).getTime(), NOW)).toBe('12월 21일 03:31');
  });

  it('refuses a value that looks like seconds', () => {
    const seconds = Math.floor((NOW + 160 * MIN) / 1000);

    expect(formatReset(seconds, NOW)).toBeUndefined();
    expect(formatReset(1e11 - 1, 0)).toBeUndefined();
    expect(formatReset(1e11 + 5 * MIN, 1e11)).toBe('5분 뒤');
  });

  it('has no text for a missing, wrong or past time', () => {
    expect(formatReset(undefined, NOW)).toBeUndefined();
    expect(formatReset(Number.NaN, NOW)).toBeUndefined();
    expect(formatReset(NOW, NOW)).toBeUndefined();
    expect(formatReset(NOW - MIN, NOW)).toBeUndefined();
  });

  it('writes English when the UI is English', () => {
    setLang('en');

    expect(formatReset(NOW + 160 * MIN, NOW)).toBe('in 2h 40m');
    expect(formatReset(new Date(2026, 11, 21, 3, 31).getTime(), NOW)).toBe('Dec 21, 03:31');
  });
});
