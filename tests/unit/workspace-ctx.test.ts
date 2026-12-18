import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../../src/lib/settings-store';
import { buildChatToolContext } from '../../src/lib/agent/chat-tool-context';

describe('workspace in a run context', () => {
  it('passes the lane and name through, so tab health issues carry the lane', () => {
    const ctx = buildChatToolContext({ workspace: { lane: 'l1', name: 'Chat' }, settings: DEFAULT_SETTINGS, provider: {} as never, browser: {} as never, ask: async () => 'deny', allowance: {} as never } as never);
    expect(ctx.workspace).toEqual({ lane: 'l1', name: 'Chat' });
  });
});
