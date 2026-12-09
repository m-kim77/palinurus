import { beforeEach, describe, expect, it } from 'vitest';
import { toCsv, toMarkdown } from '../../src/lib/autopilot/export';
import { newRun } from '../../src/lib/autopilot/runner';
import { setLang } from '../../src/lib/i18n';

beforeEach(() => setLang('ko'));

const base = newRun({
  id: 'r',
  now: 1,
  model: 'm',
  goal: 'g',
  doneWhen: 'd',
  plan: '',
  items: ['A, "one"', 'B'],
  columns: [
    { name: '가격', required: true },
    { name: '비고', required: false },
  ],
  limits: { attempts: 2, steps: 20, failStreak: 5, minutes: 0 },
  risky: 'skip',
  allowedActions: [],
  sites: [],
});
const run = {
  ...base,
  items: [
    { ...base.items[0], status: 'done' as const, values: { 가격: '1,200', 비고: '=HYPERLINK("http://evil.test","x")' } },
    { ...base.items[1], status: 'failed' as const, reason: '줄\n바꿈 | 막대' },
  ],
};

describe('toCsv', () => {
  it('writes a header and one quoted row per item', () => {
    const lines = toCsv(run).split('\r\n');
    expect(lines[0]).toBe('항목,상태,가격,비고,이유');
    expect(lines[1].startsWith('"A, ""one""",완료,"1,200",')).toBe(true);
  });

  it('defuses values a spreadsheet would run as a formula: they come from web pages', () => {
    const csv = toCsv(run);
    expect(csv).toContain(`"'=HYPERLINK(""http://evil.test"",""x"")"`);
    expect(toCsv({ ...run, items: [{ ...run.items[0], values: { 가격: '+1', 비고: '@x' } }] })).toContain(`'+1,'@x`);
  });
});

describe('toMarkdown', () => {
  it('leaves no link, image or tag from a cell to come alive where the table is pasted', () => {
    const md = toMarkdown({ ...run, items: [{ ...run.items[0], text: '![x](https://evil.test/a.png) <img src=x> [go](javascript:1)' }] });
    expect(md).not.toMatch(/(^|[^\\])\[go\]\(/);
    expect(md).not.toMatch(/(^|[^\\])<img/);
    expect(md).not.toMatch(/(^|[^\\])!\[/);
    expect(md).toContain('\\[go\\]');
  });

  it('writes a table and keeps cell text from breaking it', () => {
    const md = toMarkdown(run);
    expect(md).toContain('| 항목 | 상태 | 가격 | 비고 | 이유 |');
    expect(md).toContain('| B | 실패 |  |  | 줄 바꿈 \\| 막대 |');
  });
});
