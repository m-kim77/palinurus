import { describe, expect, it, vi } from 'vitest';
import type { ChatMessage, ChatResult, LLMClient } from '../../src/lib/providers/types';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
  tabs: { onCreated: { addListener: () => {} } },
});
const { runAgent } = await import('../../src/lib/agent/agent');

/** A model that gives these replies in turn and counts its calls. */
function model(replies: string[]): LLMClient & { calls: number } {
  const c = {
    calls: 0,
    async chat(): Promise<ChatResult> {
      return { content: replies[c.calls++] ?? 'done', toolCalls: [] };
    },
    async listModels() {
      return [];
    },
  };
  return c;
}

async function answer(reply: string, lastTool = 'web_search') {
  const client = model([reply, 'final']);
  const history: ChatMessage[] = [
    { role: 'user', content: 'User request: 파이썬 최신 버전 찾아줘' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: lastTool, arguments: {} }] },
    { role: 'tool', toolCallId: 'a', name: lastTool, content: lastTool === 'web_search' ? 'Web search "python latest" — Bing, 2 results: …' : 'Navigated to https://github.com/login' },
    { role: 'user', content: 'User request: 한국어로 짧게' },
  ];
  await runAgent({ client, ctx: { browser: {} as never, folders: [], vision: false }, history, maxSteps: 5, signal: new AbortController().signal, onEvent: () => {} });
  return client.calls;
}

describe('the "you told me to click" nudge', () => {
  it('leaves citations of web results alone, in later turns too, with or without a URL', async () => {
    expect(await answer('파이썬 3.14가 최신입니다 [1]. 자세한 내용은 [1] 링크를 열어 확인하세요: https://www.python.org/downloads/')).toBe(1);
    expect(await answer('파이썬 3.14는 2025-10-07에 나왔습니다 [1]. 자세한 내용은 [1] 링크를 열어 확인하세요.')).toBe(1);
  });

  it('a page attached to a later request makes "[12]" an element again', async () => {
    const client = model(['[12]번 다운로드 링크를 클릭하세요.', 'final']);
    const history: ChatMessage[] = [
      { role: 'user', content: 'User request: 파이썬 최신 버전 찾아줘' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'web_search', arguments: {} }] },
      { role: 'tool', toolCallId: 'a', name: 'web_search', content: 'Web search "python" — Bing, 2 results: …' },
      { role: 'assistant', content: '3.14입니다 [1].' },
      { role: 'user', content: 'Current page:\n<page_snapshot>\n[12] link "Download Python 3.14.0"\n</page_snapshot>\n\nUser request: 다운로드 버튼 눌러줘' },
    ];
    await runAgent({ client, ctx: { browser: {} as never, folders: [], vision: false }, history, maxSteps: 5, signal: new AbortController().signal, onEvent: () => {} });
    expect(client.calls).toBe(2);
  });

  it('still catches a real "click [12]" after a page action, even with a URL in the reply', async () => {
    expect(await answer('https://github.com/login 페이지를 열었습니다. 이제 [12]번 버튼을 클릭하세요.', 'navigate')).toBe(2);
    expect(await answer('폼을 채웠습니다. 이제 [12]번 버튼을 클릭하세요.', 'type')).toBe(2);
  });
});

describe('look-only runs', () => {
  it('refuse page-changing tools even when the model calls them anyway', async () => {
    const { executeTool, getToolDefs } = await import('../../src/lib/agent/tools');
    const ctx = { browser: {} as never, folders: [], vision: false, readOnly: true };
    expect(getToolDefs(ctx).map((d) => d.name)).not.toContain('click');
    const out = await executeTool('click', { ref: 1 }, ctx);
    expect(out.error).toBe(true);
    expect(out.text).toContain('not available');
  });
});
