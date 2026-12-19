/** Fakes shared by the delegate tests: a model, a page, tabs and settings. */
import { vi } from 'vitest';
import type { ChatMessage, ChatResult, LLMClient, ProviderConfig, ToolCall } from '../../src/lib/providers/types';
import { DEFAULT_SETTINGS, type Settings } from '../../src/lib/settings-store';

export const provider = (id: string, over: Partial<ProviderConfig> = {}): ProviderConfig => ({ id, name: `Local ${id}`, kind: 'openai', baseUrl: 'http://localhost:1234/v1', model: `model-${id}`, ...over });

export const baseSettings = (over: Partial<Settings> = {}): Settings => ({
  ...DEFAULT_SETTINGS,
  providers: [provider('p1'), provider('p2'), provider('p3')],
  delegateModels: ['p1', 'p2', 'p3'],
  // The stuck question is one more model call: tests that count calls turn it on themselves.
  diagnoseStuck: false,
  splitTasks: false,
  stream: false,
  ...over,
});

export type Reply = ChatResult | 'hang' | 'stuck';

export type ScriptedClient = LLMClient & { calls: number; seen: ChatMessage[][]; unstick: (r: ChatResult) => void };

/**
 * A model that answers with the given replies in order, and waits for Stop on 'hang' or when it has none left.
 * 'stuck' ignores Stop: it answers only when `unstick` is called. `seen` holds the messages of each call.
 */
export function scripted(replies: Reply[]): ScriptedClient {
  let unstick: (r: ChatResult) => void = () => undefined;
  const client: ScriptedClient = {
    calls: 0,
    seen: [],
    unstick: (r) => unstick(r),
    async listModels() {
      return [];
    },
    async chat(messages, _tools, signal) {
      client.calls++;
      client.seen.push(messages);
      const next = replies.shift();
      if (next === 'stuck') return new Promise<ChatResult>((resolve) => (unstick = resolve));
      if (next && next !== 'hang') return next;
      return new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    },
  };
  return client;
}

export const TABLE = { title: 'Dates', columns: ['what', 'when'], rows: [['deadline', '3 March']] };
export const answer = (content: string): ChatResult => ({ content, toolCalls: [] });
export const call = (name: string, args: Record<string, unknown> = {}, content = ''): ChatResult => ({ content, toolCalls: [{ id: `c-${name}-${Math.random()}`, name, arguments: args } as ToolCall] });
export const table = (content = ''): ChatResult => call('present_table', TABLE, content);

export interface PageOptions {
  /** The page text the next snapshot gives. */
  snapshot?: () => string;
  /** Browser methods that answer differently from the default empty answer. */
  methods?: Record<string, (...args: unknown[]) => unknown>;
}

/** A page that answers every browser call. */
export function fakeBrowser(opts: PageOptions = {}): never {
  return new Proxy(
    { tabId: 1 },
    {
      get(target, prop) {
        if (prop in target) return (target as Record<string | symbol, unknown>)[prop];
        if (prop === 'then') return undefined;
        const override = typeof prop === 'string' ? opts.methods?.[prop] : undefined;
        if (override) return async (...args: unknown[]) => override(...args);
        // Methods the tools look for before using them: absent here, so the plain paths run.
        if (prop === 'snapshot' || prop === 'startBrief' || prop === 'fieldState' || prop === 'fillSaved') return undefined;
        return async () => {
          if (prop === 'snapshotText') {
            return opts.snapshot?.() ?? '<page_snapshot>\nURL: https://example.com/\n</page_snapshot>';
          }
          if (prop === 'tab') return { id: 1, url: 'https://example.com/', title: 'Example' };
          if (prop === 'captchaProbe') return { url: 'https://example.com/', origin: 'https://example.com', frames: [] };
          return '';
        };
      },
    },
  ) as never;
}

export function fakeTabs(page: PageOptions = {}) {
  return { lease: vi.fn(async () => ({ browser: fakeBrowser(page) })), release: vi.fn(async () => undefined) };
}
