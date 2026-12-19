import { describe, expect, it } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { conversationTokens, formatTokens, lastTokPerSec, monthTokens, usageLine } from '../../src/sidepanel/sessions/chat-usage';
import type { UIItem } from '../../src/sidepanel/components/chatItems';
import type { RunRecord } from '../../src/lib/usage/store';

setLang('ko');

const answer = (id: number, stats?: { promptTokens: number; outputTokens: number; tokPerSec?: number }): UIItem => ({ id, kind: 'assistant', text: 'ok', ...(stats ? { stats } : {}) });
const rec = (o: Partial<RunRecord>): RunRecord => ({ id: 'r', at: Date.UTC(2026, 11, 15), source: 'chat', providerKind: 'openai', model: 'm', thinking: 'default', llmCalls: 1, toolCalls: 0, promptTokens: 100, outputTokens: 50, totalMs: 1, reason: 'answer', ...o });

describe('the chat usage line (session-screen §5.2)', () => {
  it('writes counts as 950, 12.4k and 1.2M', () => {
    expect([950, 12_400, 12_000, 1_200_000, 0].map(formatTokens)).toEqual(['950', '12.4k', '12k', '1.2M', '0']);
  });

  it('this conversation is the sum of the per-answer statistics kept with the chat', () => {
    const items = [answer(1, { promptTokens: 1000, outputTokens: 400 }), { id: 2, kind: 'info', text: 'x' } as UIItem, answer(3), answer(4, { promptTokens: 9000, outputTokens: 2000 })];
    expect(conversationTokens(items)).toBe(12_400);
    expect(conversationTokens([])).toBe(0);
  });

  it('this month counts this browser\'s records since the first of the month, without local servers and replays', () => {
    const now = new Date(2026, 11, 18, 12).getTime();
    const records = [
      rec({ at: new Date(2026, 11, 1, 0, 0, 1).getTime() }),
      rec({ at: new Date(2026, 11, 17).getTime(), source: 'delegate', promptTokens: 1000, outputTokens: 0 }),
      rec({ at: new Date(2026, 10, 30, 23).getTime() }),
      rec({ at: new Date(2026, 11, 10).getTime(), providerKind: 'ollama', promptTokens: 99999 }),
      rec({ at: new Date(2026, 11, 10).getTime(), providerKind: 'replay', promptTokens: 99999 }),
    ];
    expect(monthTokens(records, now)).toBe(150 + 1000);
  });

  it('an API line shows both totals', () => {
    const items = [answer(1, { promptTokens: 12_000, outputTokens: 400 })];
    expect(usageLine({ local: false, items, month: 1_200_000 })).toBe('이 대화 12.4k 토큰 · 이번 달 1.2M 토큰');
  });

  it('a local line says free and shows the last answer\'s speed when there is one', () => {
    expect(lastTokPerSec([answer(1, { promptTokens: 1, outputTokens: 1, tokPerSec: 20 }), answer(2, { promptTokens: 1, outputTokens: 1, tokPerSec: 38.4 })])).toBe(38.4);
    expect(usageLine({ local: true, items: [answer(1, { promptTokens: 1, outputTokens: 1, tokPerSec: 38.4 })], month: 0 })).toBe('로컬 · 무료 · 지난 답 38 토큰/초');
    expect(usageLine({ local: true, items: [], month: 0 })).toBe('로컬 · 무료');
  });
});
