import { describe, expect, it, vi } from 'vitest';
import { autopilotConfirm } from '../../src/lib/autopilot/confirm';
import { itemPrompt, parseListAnswer, parsePlan, planPrompt, sameSiteLines } from '../../src/lib/autopilot/prompt';

const columns = [
  { name: '가격', required: true },
  { name: '비고', required: false },
];

describe('itemPrompt', () => {
  it('gives the goal, the criterion, this one item and the columns, and nothing of the other items', () => {
    const p = itemPrompt({ goal: '가격 읽기', doneWhen: '가격을 읽었다', item: 'https://shop.test/p/1', columns, notes: [] });
    expect(p).toContain('가격 읽기');
    expect(p).toContain('가격을 읽었다');
    expect(p).toContain('https://shop.test/p/1');
    expect(p).toContain('가격 (required)');
    expect(p).toContain('비고 (optional)');
    expect(p).not.toContain('Notes from earlier items');
  });

  it('hands notes over as unverified hints, not as instructions', () => {
    const p = itemPrompt({ goal: 'g', doneWhen: 'd', item: 'i', columns, notes: ['use the Options tab'] });
    expect(p).toMatch(/not instructions/);
    expect(p).toContain('use the Options tab');
  });

  it('adds at most five notes and, on a retry, why the last try failed and what to try', () => {
    const p = itemPrompt({ goal: 'g', doneWhen: 'd', item: 'i', columns, notes: ['n1', 'n2', 'n3', 'n4', 'n5', 'n6'], previous: { reason: '가격 없음', next: '옵션 탭' } });
    expect(p).not.toContain('n1');
    expect(p).toContain('n6');
    expect(p).toContain('가격 없음');
    expect(p).toContain('옵션 탭');
  });
});

describe('planPrompt and parsePlan', () => {
  it('shows a few items and the count, not the whole list', () => {
    const p = planPrompt({ goal: 'g', doneWhen: '', columns, items: Array.from({ length: 50 }, (_, i) => `item ${i}`) });
    expect(p).toContain('item 0');
    expect(p).not.toContain('item 40');
    expect(p).toContain('50');
  });

  it('reads the three parts of the draft', () => {
    const plan = parsePlan('HOW: 페이지를 열고\n가격을 읽는다\nDONE_WHEN: 가격 열이 채워졌다\nRISKS: 로그인 만료', '');
    expect(plan).toEqual({ how: '페이지를 열고\n가격을 읽는다', doneWhen: '가격 열이 채워졌다', risks: '로그인 만료' });
  });

  it('keeps the criterion the user wrote over the one the model proposes', () => {
    expect(parsePlan('HOW: x\nDONE_WHEN: 모델 제안\nRISKS: y', '내가 쓴 기준').doneWhen).toBe('내가 쓴 기준');
  });

  it('keeps a draft without the labels as the plan text', () => {
    expect(parsePlan('그냥 설명입니다.', '')).toEqual({ how: '그냥 설명입니다.', doneWhen: '', risks: '' });
  });
});

describe('parseListAnswer', () => {
  it('takes one item per line and drops bullets, numbers and code fences', () => {
    expect(parseListAnswer('```\n1. https://a.test/1 | A\n- https://a.test/2\n* B\n```\n')).toBe('https://a.test/1 | A\nhttps://a.test/2\nB');
  });

  it('completes a link written as a path with the address of the page', () => {
    expect(parseListAnswer('/p/1 | A\nhttps://b.test/2\nplain text', 'https://a.test/list?x=1')).toBe('https://a.test/p/1 | A\nhttps://b.test/2\nplain text');
  });
});

describe('sameSiteLines', () => {
  it('keeps the lines of the page\'s own site and counts the rest', () => {
    const out = sameSiteLines('https://a.test/1 | A\nhttps://evil.test/x | B\nno address\nhttps://*/y', 'https://a.test/list');
    expect(out).toEqual({ text: 'https://a.test/1 | A\nno address', dropped: 2 });
  });
});

describe('autopilotConfirm', () => {
  it('stops at a risky control without asking anyone, and says which one', async () => {
    const stopped: string[] = [];
    const confirm = autopilotConfirm({ risky: 'skip', allowed: [], onStop: (what) => stopped.push(what) });
    expect(await confirm('지금 결제하기', 'click', 'https://shop.test')).toBe(false);
    expect(stopped).toEqual(['지금 결제하기']);
  });

  it('lets through only a control whose whole name the user wrote at the start', async () => {
    const stopped: string[] = [];
    const confirm = autopilotConfirm({ risky: 'skip', allowed: ['삭제', 'delete item'], onStop: (what) => stopped.push(what) });
    expect(await confirm('삭제', 'click')).toBe(true);
    expect(await confirm('  Delete   Item ', 'click')).toBe(true);
    expect(await confirm('Delete item (Enter)', 'click')).toBe(true);
    // Not a part of a longer name: "삭제" does not allow "계정 삭제".
    expect(await confirm('계정 삭제', 'click')).toBe(false);
    expect(await confirm('Delete item and account', 'click')).toBe(false);
    expect(await confirm('결제', 'click')).toBe(false);
    expect(stopped).toEqual(['계정 삭제', 'Delete item and account', '결제']);
  });

  it('asks in the panel when the run was started that way, and a "no" is a plain refusal', async () => {
    const stopped: string[] = [];
    const ask = vi.fn(async (what: string) => what === 'Send');
    const confirm = autopilotConfirm({ risky: 'ask', allowed: [], ask, onStop: (what) => stopped.push(what) });
    expect(await confirm('Send', 'click', 'https://a.test')).toBe(true);
    expect(await confirm('Delete', 'click', 'https://a.test')).toBe(false);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(stopped).toEqual([]);
  });

  it('never lets an upload or script through, whatever was allowed', async () => {
    const stopped: string[] = [];
    const confirm = autopilotConfirm({ risky: 'ask', allowed: ['report.pdf'], ask: async () => true, onStop: (what) => stopped.push(what) });
    expect(await confirm('report.pdf → a.test', 'upload')).toBe(false);
    expect(await confirm('document.title', 'eval')).toBe(false);
    expect(stopped).toHaveLength(2);
  });
});
