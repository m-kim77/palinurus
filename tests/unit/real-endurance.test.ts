import { describe, expect, it } from 'vitest';
import { QUEUE_OF, endReason, enduranceItems, enduranceMarkdown, endurancePageHtml, judgeEndurance, summariseEndurance, type EnduranceRecord } from '../../scripts/real-endurance-lib';

const items = enduranceItems(60);
const rightPicks = (upTo: number): Record<number, string> => Object.fromEntries(items.slice(0, upTo).map((item) => [item.n, QUEUE_OF[item.type]]));

describe('the list the model works through', () => {
  it('is the same every time, numbered from 1, with all three kinds mixed', () => {
    expect(enduranceItems(60)).toEqual(items);
    expect(items.map((item) => item.n)).toEqual(Array.from({ length: 60 }, (_, i) => i + 1));
    const counts = Object.fromEntries(['bug', 'question', 'notice'].map((type) => [type, items.filter((item) => item.type === type).length]));
    expect(Math.min(...Object.values(counts))).toBeGreaterThanOrEqual(12);
  });

  it('never has more than three of a kind in a row, so pressing one button all the way down fails early', () => {
    const longestRun = items.reduce((state, item) => (item.type === state.type ? { type: item.type, run: state.run + 1, max: Math.max(state.max, state.run + 1) } : { type: item.type, run: 1, max: state.max }), { type: '', run: 0, max: 1 }).max;
    expect(longestRun).toBeLessThanOrEqual(3);
  });

  it('is a page with a row and three buttons per ticket, and no word that would make the extension ask first', () => {
    const html = endurancePageHtml(items);
    expect(html.match(/<tr data-n=/g)).toHaveLength(60);
    expect(html).toContain('aria-label="Ticket 7: queue A"');
    expect(html).not.toMatch(/delete|remove|send|pay|buy|submit|삭제|전송|결제/i);
  });
});

describe('judging what the page recorded', () => {
  it('counts right and wrong picks and finds where the work first went wrong', () => {
    const first = items[0];
    const wrongQueue = QUEUE_OF[first.type] === 'A' ? 'B' : 'A';
    expect(judgeEndurance(items, rightPicks(60))).toEqual({ total: 60, labelled: 60, correct: 60, wrong: 0, cleanUntil: 60 });
    expect(judgeEndurance(items, rightPicks(25))).toEqual({ total: 60, labelled: 25, correct: 25, wrong: 0, cleanUntil: 25 });
    expect(judgeEndurance(items, { ...rightPicks(25), 1: wrongQueue })).toEqual({ total: 60, labelled: 25, correct: 24, wrong: 1, cleanUntil: 0 });
    expect(judgeEndurance(items, {})).toEqual({ total: 60, labelled: 0, correct: 0, wrong: 0, cleanUntil: 0 });
  });

  it('counts a skipped ticket as the end of the clean stretch, though later ones still count as right', () => {
    const picks = { ...rightPicks(30) };
    delete picks[11];
    expect(judgeEndurance(items, picks)).toMatchObject({ labelled: 29, correct: 29, wrong: 0, cleanUntil: 10 });
  });

  it('ignores what is not a ticket of the list or not a queue', () => {
    expect(judgeEndurance(items, { ...rightPicks(3), 99: 'A', 4: 'Z' })).toMatchObject({ labelled: 4, correct: 3, wrong: 1 });
  });
});

describe('why a run ended', () => {
  const base = { correct: 20, total: 60, timedOut: false, hasError: false, infoText: '' };
  it('names the end from what the panel showed', () => {
    expect(endReason({ ...base, correct: 60 })).toBe('completed');
    expect(endReason({ ...base, timedOut: true })).toBe('time');
    expect(endReason({ ...base, hasError: true })).toBe('error');
    expect(endReason({ ...base, infoText: '설정한 최대 단계(100)에 도달해 멈췄습니다.' })).toBe('step-limit');
    expect(endReason({ ...base, infoText: 'Stopped after the 100-step limit you set.' })).toBe('step-limit');
    expect(endReason({ ...base, infoText: 'AI가 같은 동작을 같은 결과로 계속 반복해서 멈췄습니다.' })).toBe('repeating');
    expect(endReason({ ...base, infoText: 'Stopped: the AI kept doing the same action' })).toBe('repeating');
    expect(endReason(base)).toBe('gave-up');
  });

  it('calls a run complete only when every ticket is right, whatever else happened', () => {
    expect(endReason({ ...base, correct: 60, infoText: '최대 단계(100)에 도달' })).toBe('completed');
    expect(endReason({ ...base, correct: 59, timedOut: true })).toBe('time');
  });
});

describe('summing up the runs', () => {
  const record = (over: Partial<EnduranceRecord> = {}): EnduranceRecord => ({ provider: 'ollama', model: 'qwen3:8b', think: 'on', run: 1, at: 1, seconds: 300, steps: 62, total: 60, labelled: 60, correct: 60, wrong: 0, cleanUntil: 60, reason: 'completed', ...over });
  const records = [
    record({ run: 1 }),
    record({ run: 2, steps: 100, labelled: 45, correct: 40, wrong: 5, cleanUntil: 12, reason: 'step-limit', seconds: 500 }),
    record({ run: 3, steps: 30, labelled: 30, correct: 30, wrong: 0, cleanUntil: 30, reason: 'gave-up', seconds: 100 }),
    record({ run: 4, error: 'the browser did not start', steps: 0, labelled: 0, correct: 0, cleanUntil: 0, reason: 'error' }),
    record({ think: 'off', run: 1, steps: 9, labelled: 9, correct: 3, wrong: 6, cleanUntil: 1, reason: 'repeating', seconds: 40 }),
  ];

  it('gives per model and depth the middle and the range of how far a run got, and why runs ended', () => {
    const [off, on] = summariseEndurance(records);
    expect(on).toMatchObject({ provider: 'ollama', model: 'qwen3:8b', think: 'on', runs: 3, errors: 1, completed: 1, total: 60 });
    expect(on.correct).toEqual({ median: 40, min: 30, max: 60 });
    expect(on.steps).toEqual({ median: 62, min: 30, max: 100 });
    expect(on.cleanUntil).toEqual({ median: 30, min: 12, max: 60 });
    expect(on.wrong).toEqual({ median: 0, min: 0, max: 5 });
    expect(on.medianSeconds).toBe(300);
    expect(on.reasons).toEqual({ completed: 1, 'step-limit': 1, 'gave-up': 1 });
    expect(off).toMatchObject({ think: 'off', runs: 1, completed: 0, reasons: { repeating: 1 } });
  });

  it('writes a table with one line per model and depth, and marks small samples', () => {
    const text = enduranceMarkdown(summariseEndurance(records));
    expect(text).toContain('| ollama | qwen3:8b | on | 3* | 1/3 | 40 (30–60) / 60 | 30 (12–60) | 0 (0–5) | 62 (30–100) | 300s | completed 1, step-limit 1, gave-up 1 | 1 |');
    expect(text).toContain('| ollama | qwen3:8b | off | 1* |');
    expect(text).toMatch(/\* fewer than 5 runs/);
    expect(enduranceMarkdown([])).toContain('No runs');
  });
});
