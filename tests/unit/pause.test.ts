import { describe, expect, it, vi } from 'vitest';
import type { ChatMessage, ChatResult, LLMClient } from '../../src/lib/providers/types';
import { toOpenAIMessages } from '../../src/lib/providers/openai';
import { toAnthropicMessages } from '../../src/lib/providers/anthropic';
import { toOllamaMessages } from '../../src/lib/providers/ollama';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
  tabs: { onCreated: { addListener: () => {} } },
});

const { runAgent } = await import('../../src/lib/agent/agent');
const { getToolDefs } = await import('../../src/lib/agent/tool-defs');
const { executeTool } = await import('../../src/lib/agent/tools');
const { bridgeToolDefs } = await import('../../src/lib/bridge/tools');

describe('pause/resume at turn boundaries and request_user_action', () => {
  it('pauses only after tool results (never mid-LLM call), clears memo, and keeps provider message order valid', async () => {
    const order: string[] = [];
    let pauseRequested = false;
    let releasePause!: (note?: string) => void;
    let snapCount = 0;

    const browser = {
      tabId: 1,
      async snapshotText() {
        snapCount += 1;
        return `<page_snapshot>\nURL: https://example.com/step${snapCount}\nTitle: Step ${snapCount}\n</page_snapshot>`;
      },
      async snapshot() {
        snapCount += 1;
        return {
          url: `https://example.com/step${snapCount}`,
          title: `Step ${snapCount}`,
          scrollY: 0,
          scrollHeight: 600,
          viewportHeight: 600,
          viewportWidth: 800,
          elements: [],
          omitted: 0,
          text: `Step ${snapCount}`,
          textTruncated: false,
        };
      },
    } as any;

    let callNum = 0;
    const client: LLMClient = {
      async listModels() {
        return [];
      },
      async chat(messages): Promise<ChatResult> {
        callNum += 1;
        order.push(`llm:${callNum}`);
        if (callNum === 1) {
          // User clicks Pause while LLM #1 is running; LLM #1 must NOT be interrupted.
          pauseRequested = true;
          return { content: '', toolCalls: [{ id: 'tc1', name: 'get_page', arguments: {} }] };
        }
        // On LLM #2, the last message must be the tool result containing the resume note and fresh full snapshot.
        const last = messages.at(-1)!;
        expect(last.role).toBe('tool');
        expect(last.content).toContain('[User paused and resumed]');
        expect(last.content).toContain('User note: 로그인 완료');
        expect(last.content).toContain('Step 2');
        return { content: '이어서 완료했습니다.', toolCalls: [] };
      },
    };

    const memo: { tabId?: number; text?: string } = { tabId: 1, text: 'stale-baseline' };
    const history: ChatMessage[] = [{ role: 'user', content: '진행해줘' }];
    const runPromise = runAgent({
      client,
      ctx: { browser, folders: [], vision: false, memo },
      history,
      waitIfPaused: async () => {
        if (!pauseRequested) return null;
        pauseRequested = false;
        order.push('paused');
        return new Promise((resolve) => {
          releasePause = (note) => {
            order.push('resumed');
            resolve({ resumed: true, note });
          };
        });
      },
      signal: new AbortController().signal,
      onEvent: () => {},
    });

    // Wait until pause boundary is reached
    await vi.waitFor(() => expect(order).toEqual(['llm:1', 'paused']));
    // History already has assistant(toolCalls) and tool(result), and LLM #2 has NOT started yet.
    expect(history.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
    expect(callNum).toBe(1);

    releasePause('로그인 완료');
    await runPromise;

    expect(order).toEqual(['llm:1', 'paused', 'resumed', 'llm:2']);
    expect(memo.text).toContain('Step 2');

    // Provider message conversions must all remain structurally valid after resume.
    const openai = toOpenAIMessages(history);
    expect(openai.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);

    const anthropic = toAnthropicMessages(history);
    expect(anthropic.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(anthropic.messages[2].content[0].type).toBe('tool_result');

    const ollama = toOllamaMessages(history);
    expect(ollama.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
  });

  it('exposes request_user_action only when requestUserAction is provided (never in automation or MCP bridge)', async () => {
    const withInteractive = getToolDefs({ folders: [], vision: false, requestUserAction: async () => ({ resumed: true }) });
    const withoutInteractive = getToolDefs({ folders: [], vision: false });
    const mcpTools = bridgeToolDefs({ folders: [] });

    expect(withInteractive.some((d) => d.name === 'request_user_action')).toBe(true);
    expect(withoutInteractive.some((d) => d.name === 'request_user_action')).toBe(false);
    expect(mcpTools.some((d) => d.name === 'request_user_action')).toBe(false);

    // Executing request_user_action clears memo and returns note + fresh full snapshot.
    const memo: { tabId?: number; text?: string } = { tabId: 1, text: 'old' };
    const browser = {
      tabId: 1,
      async snapshot() {
        return {
          url: 'https://example.com/after-2fa',
          title: 'Dashboard',
          scrollY: 0,
          scrollHeight: 600,
          viewportHeight: 600,
          viewportWidth: 800,
          elements: [],
          omitted: 0,
          text: 'Welcome back',
          textTruncated: false,
        };
      },
    } as any;
    const out = await executeTool(
      'request_user_action',
      { reason: '2fa', message: '2FA 코드를 입력해 주세요.' },
      {
        browser,
        folders: [],
        vision: false,
        memo,
        requestUserAction: async (reason, message) => {
          expect(reason).toBe('2fa');
          expect(message).toContain('2FA');
          return { resumed: true, note: '인증 마쳤습니다' };
        },
      },
    );
    expect(out.error).toBeFalsy();
    expect(out.text).toContain('인증 마쳤습니다');
    expect(out.text).toContain('https://example.com/after-2fa');
    expect(memo.text).toContain('https://example.com/after-2fa');
  });

  it('adds CAPTCHA hint only when a CAPTCHA iframe is detected and requestUserAction is available', async () => {
    const browser = {
      tabId: 1,
      async snapshot() {
        return {
          url: 'https://example.com/verify',
          title: 'Verify',
          scrollY: 0,
          scrollHeight: 600,
          viewportHeight: 600,
          viewportWidth: 800,
          elements: [],
          omitted: 0,
          text: 'Verify you are human',
          textTruncated: false,
          captcha: true,
        };
      },
    } as any;

    const interactive = await executeTool('get_page', {}, { browser, folders: [], vision: false, requestUserAction: async () => ({ resumed: true }) });
    expect(interactive.text).toContain('request_user_action');

    const unattended = await executeTool('get_page', {}, { browser, folders: [], vision: false });
    expect(unattended.text).not.toContain('request_user_action');

    const noCaptchaBrowser = {
      tabId: 1,
      async snapshot() {
        return {
          url: 'https://example.com/clean',
          title: 'Clean',
          scrollY: 0,
          scrollHeight: 600,
          viewportHeight: 600,
          viewportWidth: 800,
          elements: [],
          omitted: 0,
          text: 'Normal page',
          textTruncated: false,
        };
      },
    } as any;
    const cleanOut = await executeTool('get_page', {}, { browser: noCaptchaBrowser, folders: [], vision: false, requestUserAction: async () => ({ resumed: true }) });
    expect(cleanOut.text).not.toContain('request_user_action');
  });

  it('stops cleanly with reason aborted when user clicks Stop during request_user_action or turn-boundary pause', async () => {
    const events1: any[] = [];
    let calls1 = 0;
    const client1: LLMClient = {
      async listModels() {
        return [];
      },
      async chat(): Promise<ChatResult> {
        calls1 += 1;
        return { content: '', toolCalls: [{ id: 'tc1', name: 'request_user_action', arguments: { reason: 'login', message: 'Log in' } }] };
      },
    };
    await runAgent({
      client: client1,
      ctx: { browser: { tabId: 1 } as any, folders: [], vision: false, requestUserAction: async () => ({ resumed: false }) },
      history: [{ role: 'user', content: 'login' }],
      signal: new AbortController().signal,
      onEvent: (e) => events1.push(e),
    });
    expect(calls1).toBe(1);
    expect(events1.at(-1)).toEqual({ type: 'done', reason: 'aborted' });

    const events2: any[] = [];
    let calls2 = 0;
    const client2: LLMClient = {
      async listModels() {
        return [];
      },
      async chat(): Promise<ChatResult> {
        calls2 += 1;
        return { content: '', toolCalls: [{ id: 'tc2', name: 'get_page', arguments: {} }] };
      },
    };
    await runAgent({
      client: client2,
      ctx: { browser: { tabId: 1, snapshotText: async () => '<page_snapshot></page_snapshot>' } as any, folders: [], vision: false },
      history: [{ role: 'user', content: 'go' }],
      waitIfPaused: async () => ({ resumed: false }),
      signal: new AbortController().signal,
      onEvent: (e) => events2.push(e),
    });
    expect(calls2).toBe(1);
    expect(events2.at(-1)).toEqual({ type: 'done', reason: 'aborted' });
  });
});
